import { describe, it, expect, vi } from 'vitest';
import {
  Address,
  Keypair,
  Networks,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  SorobanClient,
  SorobanVerificationError,
  decodeOnChainInvoice,
  decodePaidEvent,
  normaliseInvoiceStatus,
} from '../../src/stellar/soroban.client.js';

const CONTRACT_ID = 'CCG6V5QEJZ2QI7EXIRVQXCHUIFUROXUBMZPTSCRJHOO35CAQ2HZ6IJGC';
const INVOICE_ID = `0x${'ab'.repeat(32)}`;

function bytes32ScVal(fill: number) {
  return xdr.ScVal.scvBytes(Buffer.alloc(32, fill));
}

function invoiceScVal(overrides: Record<string, xdr.ScVal> = {}) {
  const issuer = Keypair.random().publicKey();
  const payer = Keypair.random().publicKey();
  const entries: Array<[string, xdr.ScVal]> = [
    ['issuer', Address.fromString(issuer).toScVal()],
    ['token', Address.fromString(CONTRACT_ID).toScVal()],
    ['amount', nativeToScVal(15_000_000n, { type: 'i128' })],
    ['content_hash', bytes32ScVal(9)],
    ['memo', nativeToScVal('INV-2026-0001', { type: 'string' })],
    ['status', xdr.ScVal.scvU32(1)],
    ['payer', Address.fromString(payer).toScVal()],
    ['created_at', nativeToScVal(1_700_000_000, { type: 'u64' })],
    ['due_date', nativeToScVal(1_700_086_400, { type: 'u64' })],
    ['paid_at', nativeToScVal(1_700_000_500, { type: 'u64' })],
  ];

  const merged = entries.map(([key, value]) => {
    const override = Object.prototype.hasOwnProperty.call(overrides, key)
      ? overrides[key]
      : value;
    return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: override });
  });

  return xdr.ScVal.scvMap(merged);
}

function paidEvent(): any {
  const payer = Keypair.random().publicKey();
  const issuer = Keypair.random().publicKey();
  const value = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('payer'), val: Address.fromString(payer).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('issuer'), val: Address.fromString(issuer).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token'), val: Address.fromString(CONTRACT_ID).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(15_000_000n, { type: 'i128' }) }),
  ]);

  return {
    id: '1-1',
    type: 'contract',
    ledger: 100,
    ledgerClosedAt: '2026-10-20T00:00:00Z',
    pagingToken: '100-1',
    inSuccessfulContractCall: true,
    txHash: 'f'.repeat(64),
    contractId: CONTRACT_ID,
    topic: [xdr.ScVal.scvSymbol('paid'), xdr.ScVal.scvBytes(Buffer.from(INVOICE_ID.slice(2), 'hex'))],
    value,
  };
}

describe('Soroban on-chain decoding', () => {
  it('decodes a paid invoice record, including i128 amount and status', () => {
    const record = decodeOnChainInvoice(scValToNative(invoiceScVal()), INVOICE_ID);

    expect(record.invoiceId).toBe(INVOICE_ID);
    expect(record.amount).toBe(15_000_000n);
    expect(record.status).toBe('PAID');
    expect(record.contentHash).toBe(`0x${'09'.repeat(32)}`);
    expect(record.memo).toBe('INV-2026-0001');
    expect(record.paidAt).toBe(1_700_000_500);
    expect(record.payer).toMatch(/^G/);
  });

  it('decodes an unpaid invoice with no payer', () => {
    const record = decodeOnChainInvoice(
      scValToNative(invoiceScVal({ status: xdr.ScVal.scvU32(0), payer: xdr.ScVal.scvVoid() })),
      INVOICE_ID
    );

    expect(record.status).toBe('UNPAID');
    expect(record.payer).toBeNull();
  });

  it('accepts both numeric and symbol-encoded status values', () => {
    expect(normaliseInvoiceStatus(2)).toBe('CANCELLED');
    expect(normaliseInvoiceStatus('PAID')).toBe('PAID');
  });

  it('decodes the typed paid event only for the requested invoice', () => {
    const event = paidEvent();
    const settlement = decodePaidEvent(event, INVOICE_ID);

    expect(settlement).not.toBeNull();
    expect(settlement?.txHash).toBe(event.txHash);
    expect(settlement?.ledger).toBe(100);
    expect(settlement?.amount).toBe(15_000_000n);
    expect(settlement?.issuer).toMatch(/^G/);
    expect(settlement?.token).toBe(CONTRACT_ID);

    expect(decodePaidEvent(event, `0x${'cd'.repeat(32)}`)).toBeNull();
  });

  it('ignores non-payment events', () => {
    const event = paidEvent();
    event.topic[0] = xdr.ScVal.scvSymbol('created');
    expect(decodePaidEvent(event, INVOICE_ID)).toBeNull();
  });
});

describe('Soroban payment proof verification', () => {
  const baseInput = {
    txHash: 'f'.repeat(64),
    invoiceIdHex: INVOICE_ID,
    expectedIssuer: Keypair.random().publicKey(),
    expectedToken: CONTRACT_ID,
    minimumAmount: 15_000_000n,
  };

  function makeClient(events: any[], txStatus = 'SUCCESS') {
    const server = {
      _getTransaction: vi.fn().mockResolvedValue({ status: txStatus, ledger: 100 }),
      getEvents: vi.fn().mockResolvedValue({ events, cursor: 'cursor', latestLedger: 120 }),
      getLatestLedger: vi.fn().mockResolvedValue({ sequence: 120 }),
    };
    return new SorobanClient({
      server: server as any,
      contractId: CONTRACT_ID,
      networkPassphrase: Networks.TESTNET,
      simulationSource: baseInput.expectedIssuer,
    });
  }

  it('rejects a successful transaction that contains no paid event for the invoice', async () => {
    const client = makeClient([]);

    await expect(client.verifyInvoicePayment(baseInput)).rejects.toMatchObject({
      code: 'PAYMENT_EVENT_NOT_FOUND',
    });
  });

  it('rejects a failed transaction even if it has a matching event', async () => {
    const client = makeClient([paidEvent()], 'FAILED');

    await expect(client.verifyInvoicePayment(baseInput)).rejects.toMatchObject({
      code: 'TRANSACTION_FAILED',
    });
  });

  it('rejects settlement below the invoice amount', async () => {
    const client = makeClient([paidEvent()]);

    await expect(
      client.verifyInvoicePayment({ ...baseInput, minimumAmount: 20_000_000n })
    ).rejects.toBeInstanceOf(SorobanVerificationError);
  });

  it('normalises lifecycle events for durable indexing', async () => {
    const client = makeClient([paidEvent()]);
    const events = await client.getContractEvents(100, 100);

    expect(events).toHaveLength(1);
    expect(events[0].name).toBe('paid');
    expect(events[0].invoiceId).toBe(INVOICE_ID);
    expect(events[0].payload.amount).toBe('15000000');
    expect(events[0].txHash).toBe('f'.repeat(64));
  });

  it('accepts a matching settlement event', async () => {
    const event = paidEvent();
    const expectedIssuer = scValToNative(
      (event.value as xdr.ScVal).map()!.find(
        (entry) => entry.key().sym().toString() === 'issuer'
      )!.val()
    ) as string;

    const client = makeClient([event]);
    const settlement = await client.verifyInvoicePayment({
      ...baseInput,
      expectedIssuer,
    });

    expect(settlement.txHash).toBe(baseInput.txHash);
    expect(settlement.amount).toBe(15_000_000n);
  });
});
