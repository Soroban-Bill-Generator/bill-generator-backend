import {
  rpc,
  xdr,
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  BASE_FEE,
  scValToNative,
  nativeToScVal,
} from '@stellar/stellar-sdk';
import { env } from '../config/env.js';
import { logger } from '../logger/index.js';

/**
 * Upper bound on how many ledgers of contract events the reconciliation
 * worker will scan. Soroban RPC only retains a bounded event window, so this
 * is deliberately conservative (roughly one day of ledgers).
 */
export const DEFAULT_EVENT_LOOKBACK_LEDGERS = 17_280;

const EVENT_PAGE_SIZE = 200;
const MAX_EVENT_PAGES = 20;
/*
 * stellar-rpc caps a single getEvents scan at 10,000 ledgers. Larger lookbacks
 * must be queried as consecutive windows or events near `toLedger` are missed.
 */
const MAX_LEDGERS_PER_SCAN = 10_000;

export type OnChainInvoiceStatus = 'UNPAID' | 'PAID' | 'CANCELLED';

export interface OnChainInvoice {
  invoiceId: string;
  issuer: string;
  token: string;
  amount: bigint;
  contentHash: string;
  memo: string;
  status: OnChainInvoiceStatus;
  payer: string | null;
  createdAt: number;
  dueDate: number;
  paidAt: number;
}

export interface SorobanSettlement {
  txHash: string;
  ledger: number;
  ledgerClosedAt: string | null;
  payer: string;
  issuer: string;
  token: string;
  amount: bigint;
}

export interface VerifyInvoicePaymentInput {
  txHash: string;
  invoiceIdHex: string;
  expectedIssuer: string;
  expectedToken?: string | null;
  minimumAmount: bigint;
}

export interface PrepareInvoiceInput {
  issuer: string;
  invoiceIdHex: string;
  tokenContractId: string;
  amount: bigint;
  contentHashHex: string;
  memo: string;
  dueDateUnix: number;
}

export interface SubmittedTransaction {
  hash: string;
  ledger: number;
  status: 'SUCCESS' | 'FAILED' | 'PENDING';
}

export interface IndexedContractEvent {
  id: string;
  contractId: string;
  ledger: number;
  txHash: string;
  name: 'created' | 'paid' | 'cancelled';
  invoiceId: string | null;
  ledgerClosedAt: string;
  payload: Record<string, unknown>;
}

/** Converts contract-native values into JSON that PostgreSQL can store. */
export function toJsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `0x${Buffer.from(value).toString('hex')}`;
  }
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        toJsonSafe(entry),
      ])
    );
  }
  return value;
}

/**
 * Raised when the chain is reachable but the evidence does not prove the
 * settlement the caller claims. The API maps `code` to a stable RFC 7807 code.
 */
export class SorobanVerificationError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SorobanVerificationError';
    this.code = code;
  }
}

function stripHexPrefix(value: string): string {
  return value.replace(/^0x/i, '').toLowerCase();
}

function hexToBytes(value: string, expectedLength: number, field: string): Buffer {
  const clean = stripHexPrefix(value);
  if (!/^[0-9a-f]+$/.test(clean) || clean.length !== expectedLength * 2) {
    throw new Error(`${field} must be a ${expectedLength}-byte hex string`);
  }
  return Buffer.from(clean, 'hex');
}

function bytesToHex(value: unknown): string {
  if (Buffer.isBuffer(value)) {
    return `0x${value.toString('hex')}`;
  }
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value).toString('hex')}`;
  }
  if (typeof value === 'string') {
    // scValToNative may already decode bytes to a string in some SDK versions.
    return value.startsWith('0x') ? value : `0x${Buffer.from(value, 'utf8').toString('hex')}`;
  }
  throw new Error('Unable to decode bytes value from Soroban response');
}

function toBigInt(value: unknown, field: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error(`Unable to decode integer field "${field}" from Soroban response`);
}

function toNumber(value: unknown, field: string): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  throw new Error(`Unable to decode numeric field "${field}" from Soroban response`);
}

/**
 * `#[contracttype]` unit enums encode as a u32 discriminant, but older SDKs
 * occasionally surface the variant symbol. Accept both so a contract upgrade
 * cannot silently produce a wrong status.
 */
export function normaliseInvoiceStatus(value: unknown): OnChainInvoiceStatus {
  if (typeof value === 'number' || typeof value === 'bigint') {
    const discriminant = Number(value);
    if (discriminant === 0) return 'UNPAID';
    if (discriminant === 1) return 'PAID';
    if (discriminant === 2) return 'CANCELLED';
  }
  if (typeof value === 'string') {
    const upper = value.toUpperCase();
    if (upper === 'UNPAID' || upper === 'PAID' || upper === 'CANCELLED') {
      return upper as OnChainInvoiceStatus;
    }
  }
  if (Array.isArray(value) && value.length > 0) {
    return normaliseInvoiceStatus(value[0]);
  }
  throw new Error(`Unknown on-chain invoice status: ${String(value)}`);
}

/**
 * Decodes the `Invoice` struct returned by `get_invoice` / `pay_invoice`.
 * Exported for unit testing without a live RPC.
 */
export function decodeOnChainInvoice(native: unknown, invoiceIdHex?: string): OnChainInvoice {
  if (!native || typeof native !== 'object') {
    throw new Error('Contract returned an empty invoice record');
  }
  const record = native as Record<string, unknown>;
  const rawPayer = record.payer;

  return {
    invoiceId: invoiceIdHex ? `0x${stripHexPrefix(invoiceIdHex)}` : bytesToHex(record.invoice_id),
    issuer: String(record.issuer),
    token: String(record.token),
    amount: toBigInt(record.amount, 'amount'),
    contentHash: bytesToHex(record.content_hash),
    memo: String(record.memo),
    status: normaliseInvoiceStatus(record.status),
    payer: rawPayer === null || rawPayer === undefined ? null : String(rawPayer),
    createdAt: toNumber(record.created_at, 'created_at'),
    dueDate: toNumber(record.due_date, 'due_date'),
    paidAt: toNumber(record.paid_at, 'paid_at'),
  };
}

/**
 * Decodes a typed `paid` contract event. Returns null for any other topic.
 */
export function decodePaidEvent(
  event: { txHash: string; ledger: number; ledgerClosedAt: string; topic: xdr.ScVal[]; value: xdr.ScVal },
  invoiceIdHex?: string
): SorobanSettlement | null {
  const topicName = scValToNative(event.topic[0]);
  if (topicName !== 'paid') {
    return null;
  }

  const topicInvoiceId = event.topic[1] ? bytesToHex(scValToNative(event.topic[1])) : undefined;
  if (invoiceIdHex && topicInvoiceId && topicInvoiceId !== `0x${stripHexPrefix(invoiceIdHex)}`) {
    return null;
  }

  const payload = scValToNative(event.value) as Record<string, unknown>;
  return {
    txHash: event.txHash,
    ledger: event.ledger,
    ledgerClosedAt: event.ledgerClosedAt ?? null,
    payer: String(payload.payer),
    issuer: String(payload.issuer),
    token: String(payload.token),
    amount: toBigInt(payload.amount, 'amount'),
  };
}

export class SorobanClient {
  private server: rpc.Server;
  private contractId: string;
  private networkPassphrase: string;
  private simulationSource?: string;

  constructor(options?: {
    rpcUrl?: string;
    contractId?: string;
    networkPassphrase?: string;
    simulationSource?: string;
    server?: rpc.Server;
  }) {
    const rpcUrl = options?.rpcUrl ?? env.SOROBAN_RPC_URL;
    this.server = options?.server ?? new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
    this.contractId = options?.contractId ?? env.INVOICE_REGISTRY_CONTRACT_ID;
    this.networkPassphrase = options?.networkPassphrase ?? env.STELLAR_NETWORK_PASSPHRASE;
    this.simulationSource = options?.simulationSource ?? env.SOROBAN_SIMULATION_SOURCE;
  }

  getContractId(): string {
    return this.contractId;
  }

  getNetworkPassphrase(): string {
    return this.networkPassphrase;
  }

  /** Health probe for Soroban RPC. */
  async checkHealth(): Promise<boolean> {
    try {
      const health = await this.server.getHealth();
      return health.status === 'healthy';
    } catch (err) {
      logger.warn({ err }, 'Soroban RPC health check failed');
      return false;
    }
  }

  /**
   * Public key used as the simulation source. Simulation needs an existing
   * account for its sequence number; it is never signed or mutated.
   */
  private getSimulationSource(): string {
    if (this.simulationSource) return this.simulationSource;
    if (env.SOROBAN_SIMULATION_SOURCE) return env.SOROBAN_SIMULATION_SOURCE;
    if (env.SERVER_SIGNER_SECRET_KEY) {
      return Keypair.fromSecret(env.SERVER_SIGNER_SECRET_KEY).publicKey();
    }
    throw new Error(
      'SOROBAN_SIMULATION_SOURCE (or SERVER_SIGNER_SECRET_KEY) is required for Soroban state reads'
    );
  }

  /**
   * Fetches only the raw status/ledger. The SDK's typed parser cannot decode
   * newer Protocol transaction meta (v4+), while the raw RPC response can.
   */
  async getTransaction(txHash: string): Promise<{ status: string; ledger?: number }> {
    const rawServer = this.server as unknown as {
      _getTransaction: (hash: string) => Promise<{ status: string; ledger?: number }>;
    };
    return rawServer._getTransaction(txHash);
  }

  async getLatestLedger(): Promise<number> {
    const latest = await this.server.getLatestLedger();
    return latest.sequence;
  }

  /** Reads an invoice directly from contract storage via read-only simulation. */
  async getOnChainInvoice(invoiceIdHex: string): Promise<OnChainInvoice | null> {
    const account = await this.server.getAccount(this.getSimulationSource());
    const contract = new Contract(this.contractId);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(contract.call('get_invoice', this.invoiceIdToScVal(invoiceIdHex)))
      .setTimeout(30)
      .build();

    const simulation = await this.server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
      return null;
    }

    const retval = simulation.result.retval;
    if (retval.switch().name === 'scvVoid') {
      return null;
    }

    return decodeOnChainInvoice(scValToNative(retval), invoiceIdHex);
  }

  /**
   * Finds the `paid` event emitted for `invoiceIdHex`, optionally restricted to
   * a single transaction, within the RPC event retention window.
   */
  async findPaidEvent(
    invoiceIdHex: string,
    options: { fromLedger?: number; toLedger?: number; txHash?: string } = {}
  ): Promise<SorobanSettlement | null> {
    const latest = await this.server.getLatestLedger();
    const toLedger = options.toLedger ?? latest.sequence;
    const fromLedger =
      options.fromLedger ?? Math.max(1, toLedger - DEFAULT_EVENT_LOOKBACK_LEDGERS);

    if (fromLedger > toLedger) {
      return null;
    }

    // Topic filters are matched server-side by raw XDR and can silently miss
    // events after SDK/protocol upgrades, so scan the registry's lifecycle
    // events and match the paid topic locally.
    const filters: rpc.Api.EventFilter[] = [
      { type: 'contract', contractIds: [this.contractId] },
    ];

    for (
      let windowStart = fromLedger;
      windowStart <= toLedger;
      windowStart += MAX_LEDGERS_PER_SCAN
    ) {
      const windowEnd = Math.min(
        windowStart + MAX_LEDGERS_PER_SCAN - 1,
        toLedger
      );

      let cursor: string | undefined;
      for (let page = 0; page < MAX_EVENT_PAGES; page++) {
        const response = await this.server.getEvents({
          // Ledger-range and cursor pagination modes are mutually exclusive.
          startLedger: cursor ? undefined : windowStart,
          endLedger: cursor ? undefined : windowEnd,
          cursor,
          filters,
          limit: EVENT_PAGE_SIZE,
        });

        for (const event of response.events) {
          // The parsed SDK response may omit inSuccessfulContractCall (raw RPC
          // includes it), so only reject an explicit false.
          if (event.inSuccessfulContractCall === false) continue;
          if (options.txHash && event.txHash !== options.txHash) continue;
          const settlement = decodePaidEvent(event, invoiceIdHex);
          if (settlement) return settlement;
        }

        if (response.events.length < EVENT_PAGE_SIZE || !response.cursor) {
          break;
        }
        if (response.cursor === cursor) {
          break;
        }
        cursor = response.cursor;
      }
    }

    return null;
  }

  /**
   * Proves that `txHash` settled this invoice: the transaction must be SUCCESS,
   * and must contain the contract's `paid` event for this invoice with an
   * issuer/token/amount matching the merchant's expectations. A successful
   * transaction hash alone is never sufficient.
   */
  async verifyInvoicePayment(input: VerifyInvoicePaymentInput): Promise<SorobanSettlement> {
    const tx = await this.getTransaction(input.txHash);
    if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new SorobanVerificationError(
        'TRANSACTION_FAILED',
        `Soroban transaction status is "${tx.status}". Settlement not confirmed.`
      );
    }
    if (!tx.ledger || tx.ledger <= 0) {
      throw new SorobanVerificationError(
        'TRANSACTION_PENDING',
        'Transaction has not yet been included in a closed ledger.'
      );
    }

    const settlement = await this.findPaidEvent(input.invoiceIdHex, {
      fromLedger: tx.ledger,
      toLedger: tx.ledger,
      txHash: input.txHash,
    });

    if (!settlement) {
      throw new SorobanVerificationError(
        'PAYMENT_EVENT_NOT_FOUND',
        `Transaction "${input.txHash}" does not contain a paid event for this invoice.`
      );
    }
    if (settlement.issuer !== input.expectedIssuer) {
      throw new SorobanVerificationError(
        'PAYMENT_WRONG_RECIPIENT',
        `On-chain issuer ${settlement.issuer} does not match merchant address ${input.expectedIssuer}.`
      );
    }
    if (input.expectedToken && settlement.token !== input.expectedToken) {
      throw new SorobanVerificationError(
        'PAYMENT_WRONG_ASSET',
        `On-chain token ${settlement.token} does not match invoice token ${input.expectedToken}.`
      );
    }
    if (settlement.amount < input.minimumAmount) {
      throw new SorobanVerificationError(
        'PAYMENT_UNDERPAID',
        `On-chain settlement of ${settlement.amount} is less than required ${input.minimumAmount}.`
      );
    }

    return settlement;
  }

  /**
   * Looks up the settlement event for reconciliation when the payer never
   * called the verify endpoint. Returns null when no event is inside the
   * retention window.
   */
  async findInvoiceSettlement(invoiceIdHex: string): Promise<SorobanSettlement | null> {
    return this.findPaidEvent(invoiceIdHex);
  }

  /**
   * Returns every invoice-lifecycle event emitted by the registry in a ledger
   * range. Used by the durable event indexer so settlements outlive the RPC
   * retention window.
   */
  async getContractEvents(
    fromLedger: number,
    toLedger: number
  ): Promise<IndexedContractEvent[]> {
    const filters: rpc.Api.EventFilter[] = [
      { type: 'contract', contractIds: [this.contractId] },
    ];
    const indexed: IndexedContractEvent[] = [];

    for (
      let windowStart = fromLedger;
      windowStart <= toLedger;
      windowStart += MAX_LEDGERS_PER_SCAN
    ) {
      const windowEnd = Math.min(
        windowStart + MAX_LEDGERS_PER_SCAN - 1,
        toLedger
      );
      let cursor: string | undefined;

      for (let page = 0; page < MAX_EVENT_PAGES; page++) {
        const response = await this.server.getEvents({
          startLedger: cursor ? undefined : windowStart,
          endLedger: cursor ? undefined : windowEnd,
          cursor,
          filters,
          limit: EVENT_PAGE_SIZE,
        });

        for (const event of response.events) {
          if (event.inSuccessfulContractCall === false) continue;
          const name = scValToNative(event.topic[0]);
          if (name !== 'created' && name !== 'paid' && name !== 'cancelled') continue;

          const invoiceId = event.topic[1]
            ? bytesToHex(scValToNative(event.topic[1]))
            : null;

          indexed.push({
            id: event.id,
            contractId: this.contractId,
            ledger: event.ledger,
            txHash: event.txHash,
            name,
            invoiceId,
            ledgerClosedAt: event.ledgerClosedAt,
            payload: toJsonSafe(scValToNative(event.value)) as Record<string, unknown>,
          });
        }

        if (response.events.length < EVENT_PAGE_SIZE || !response.cursor) {
          break;
        }
        if (response.cursor === cursor) break;
        cursor = response.cursor;
      }
    }

    return indexed;
  }

  /**
   * Builds an unsigned `create_invoice` transaction for the merchant wallet to
   * sign. The backend never holds merchant keys.
   */
  async prepareCreateInvoiceTransaction(
    input: PrepareInvoiceInput
  ): Promise<{ xdr: string; contractId: string; invoiceId: string }> {
    const account = await this.server.getAccount(input.issuer);
    const contract = new Contract(this.contractId);
    const args = [
      Address.fromString(input.issuer).toScVal(),
      this.invoiceIdToScVal(input.invoiceIdHex),
      Address.fromString(input.tokenContractId).toScVal(),
      nativeToScVal(input.amount, { type: 'i128' }),
      this.bytesToScVal(input.contentHashHex),
      nativeToScVal(input.memo, { type: 'string' }),
      nativeToScVal(input.dueDateUnix, { type: 'u64' }),
    ];

    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(contract.call('create_invoice', ...args))
      .setTimeout(300)
      .build();

    const prepared = await this.server.prepareTransaction(tx);
    return {
      xdr: prepared.toXDR(),
      contractId: this.contractId,
      invoiceId: `0x${stripHexPrefix(input.invoiceIdHex)}`,
    };
  }

  /** Submits a merchant-signed transaction and waits for ledger finality. */
  async submitSignedTransaction(signedXdr: string): Promise<SubmittedTransaction> {
    let tx;
    try {
      tx = TransactionBuilder.fromXDR(signedXdr, this.networkPassphrase);
    } catch (err) {
      throw new SorobanVerificationError('INVALID_SIGNED_XDR', `Unable to decode signed XDR: ${String(err)}`);
    }

    if (!('operations' in tx)) {
      throw new SorobanVerificationError(
        'INVALID_SIGNED_XDR',
        'Fee-bump transactions are not accepted; submit the prepared transaction directly.'
      );
    }

    const sent = await this.server.sendTransaction(tx);
    if (sent.status === 'ERROR') {
      throw new SorobanVerificationError(
        'TRANSACTION_REJECTED',
        'Soroban RPC rejected the signed transaction during submission.'
      );
    }

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const result = await this.getTransaction(sent.hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { hash: sent.hash, ledger: result.ledger ?? 0, status: 'SUCCESS' };
      }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        return { hash: sent.hash, ledger: result.ledger ?? 0, status: 'FAILED' };
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }

    return { hash: sent.hash, ledger: 0, status: 'PENDING' };
  }

  invoiceIdToScVal(invoiceIdHex: string): xdr.ScVal {
    return xdr.ScVal.scvBytes(hexToBytes(invoiceIdHex, 32, 'invoice_id'));
  }

  bytesToScVal(hex: string): xdr.ScVal {
    return xdr.ScVal.scvBytes(hexToBytes(hex, 32, 'bytes32'));
  }
}

export const sorobanClient = new SorobanClient();
