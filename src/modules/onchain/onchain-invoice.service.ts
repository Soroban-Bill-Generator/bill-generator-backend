import { Asset } from '@stellar/stellar-sdk';
import {
  CurrencyType,
  InvoiceStatus,
  Merchant,
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { Errors } from '../../errors/problem-details.js';
import { logger } from '../../logger/index.js';
import { getNetworkPassphrase, TESTNET_SAC_ADDRESSES } from '../../stellar/config.js';
import {
  OnChainInvoice,
  SorobanSettlement,
  sorobanClient,
  SorobanVerificationError,
} from '../../stellar/soroban.client.js';
import { eventIndexerService } from './event-indexer.service.js';

type InvoiceWithMerchant = Prisma.InvoiceGetPayload<{ include: { merchant: true } }>;

export interface ChainSettlementResult {
  synced: boolean;
  reason?: string;
  txHash?: string;
  payer?: string;
  amountStroops?: string;
  ledger?: number;
}

/**
 * Resolves the SEP-41 token contract that backs an invoice. Native XLM is
 * settled through its Stellar Asset Contract, which is derived from the
 * configured network passphrase rather than hard-coded.
 */
export function resolveInvoiceToken(invoice: {
  currencyType: CurrencyType;
  tokenContractId: string | null;
}): string | null {
  if (invoice.tokenContractId) {
    return invoice.tokenContractId;
  }
  if (invoice.currencyType === CurrencyType.NATIVE_XLM) {
    try {
      return Asset.native().contractId(getNetworkPassphrase());
    } catch {
      return TESTNET_SAC_ADDRESSES.NATIVE_XLM;
    }
  }
  return null;
}

function requireToken(invoice: InvoiceWithMerchant): string {
  const token = resolveInvoiceToken(invoice);
  if (!token) {
    throw Errors.unprocessableEntity(
      'Invoice has no token contract. Set tokenContractId or use a native XLM invoice.',
      'SOROBAN_TOKEN_REQUIRED'
    );
  }
  return token;
}

function serialiseInvoice(record: OnChainInvoice) {
  return {
    invoiceId: record.invoiceId,
    issuer: record.issuer,
    token: record.token,
    amount: record.amount.toString(),
    contentHash: record.contentHash,
    memo: record.memo,
    status: record.status,
    payer: record.payer,
    createdAt: record.createdAt,
    dueDate: record.dueDate,
    paidAt: record.paidAt,
  };
}

function normaliseHex(value: string): string {
  return value.replace(/^0x/i, '').toLowerCase();
}

export class OnchainInvoiceService {
  private async loadInvoice(merchantId: string, invoiceId: string): Promise<InvoiceWithMerchant> {
    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, merchantId },
      include: { merchant: true },
    });

    if (!invoice) {
      throw Errors.notFound(`Invoice with ID ${invoiceId} was not found.`);
    }

    return invoice;
  }

  /**
   * Returns the contract's view of an invoice next to the database view so
   * operators can detect drift. Never mutates state.
   */
  async getInvoiceStatus(merchantId: string, invoiceId: string) {
    const invoice = await this.loadInvoice(merchantId, invoiceId);
    if (!invoice.onchainInvoiceId) {
      throw Errors.unprocessableEntity(
        'Invoice has not been issued with an on-chain identifier.',
        'INVOICE_NOT_ANCHORED'
      );
    }

    const record = await sorobanClient.getOnChainInvoice(invoice.onchainInvoiceId);
    return {
      invoiceId: invoice.id,
      onchainInvoiceId: invoice.onchainInvoiceId,
      tokenContractId: resolveInvoiceToken(invoice),
      registered: record !== null,
      databaseStatus: invoice.status,
      onchain: record ? serialiseInvoice(record) : null,
    };
  }

  /**
   * Builds the unsigned `create_invoice` invocation. The merchant signs with
   * their own wallet; the backend holds no merchant key.
   */
  async prepareIssue(merchantId: string, invoiceId: string) {
    const invoice = await this.loadInvoice(merchantId, invoiceId);

    if (invoice.status !== InvoiceStatus.ISSUED && invoice.status !== InvoiceStatus.OVERDUE) {
      throw Errors.conflict(
        'Only issued or overdue invoices can be registered on-chain.',
        'INVOICE_NOT_ISSUED'
      );
    }

    if (invoice.currencyType === CurrencyType.STELLAR_CLASSIC) {
      throw Errors.unprocessableEntity(
        'Stellar Classic invoices settle through Horizon and are not registered on Soroban.',
        'SOROBAN_NOT_APPLICABLE'
      );
    }

    if (!invoice.onchainInvoiceId) {
      throw Errors.unprocessableEntity(
        'Invoice has no on-chain identifier.',
        'INVOICE_NOT_ANCHORED'
      );
    }

    const tokenContractId = requireToken(invoice);

    const existing = await sorobanClient.getOnChainInvoice(invoice.onchainInvoiceId);
    if (existing) {
      throw Errors.conflict(
        'This invoice is already registered in the InvoiceRegistry contract.',
        'INVOICE_ALREADY_ONCHAIN'
      );
    }

    const dueDateUnix = Math.floor(
      new Date(`${invoice.dueDate.toISOString().split('T')[0]}T23:59:59Z`).getTime() / 1000
    );

    const prepared = await sorobanClient.prepareCreateInvoiceTransaction({
      issuer: invoice.merchant.stellarAddress,
      invoiceIdHex: invoice.onchainInvoiceId,
      tokenContractId,
      amount: invoice.amountStroops,
      contentHashHex: invoice.contentHash,
      memo: invoice.memoText,
      dueDateUnix,
    });

    return {
      ...prepared,
      invoiceId: invoice.id,
      onchainInvoiceId: invoice.onchainInvoiceId,
      networkPassphrase: sorobanClient.getNetworkPassphrase(),
      tokenContractId,
      amountStroops: invoice.amountStroops.toString(),
    };
  }

  /**
   * Submits the merchant-signed registration and verifies that the on-chain
   * record matches the database terms before recording it.
   */
  async submitIssue(merchantId: string, invoiceId: string, signedXdr: string) {
    const invoice = await this.loadInvoice(merchantId, invoiceId);

    if (invoice.status !== InvoiceStatus.ISSUED && invoice.status !== InvoiceStatus.OVERDUE) {
      throw Errors.conflict(
        'Only issued or overdue invoices can be registered on-chain.',
        'INVOICE_NOT_ISSUED'
      );
    }

    if (!invoice.onchainInvoiceId) {
      throw Errors.unprocessableEntity(
        'Invoice has no on-chain identifier.',
        'INVOICE_NOT_ANCHORED'
      );
    }

    const tokenContractId = requireToken(invoice);
    const submitted = await sorobanClient.submitSignedTransaction(signedXdr);

    if (submitted.status === 'FAILED') {
      throw Errors.paymentVerificationFailed(
        `Soroban registration transaction ${submitted.hash} failed on-chain.`,
        'ONCHAIN_TRANSACTION_FAILED'
      );
    }

    if (submitted.status === 'PENDING') {
      throw Errors.conflict(
        `Soroban registration transaction ${submitted.hash} is still pending finality.`,
        'ONCHAIN_TRANSACTION_PENDING'
      );
    }

    const record = await sorobanClient.getOnChainInvoice(invoice.onchainInvoiceId);
    if (!record) {
      throw Errors.upstreamRpc(
        'Registration transaction succeeded but the contract record is not readable yet.'
      );
    }

    const expectedMemo = invoice.memoText.trim();
    const mismatches: string[] = [];
    if (record.issuer !== invoice.merchant.stellarAddress) mismatches.push('issuer');
    if (record.token !== tokenContractId) mismatches.push('token');
    if (record.amount !== invoice.amountStroops) mismatches.push('amount');
    if (normaliseHex(record.contentHash) !== normaliseHex(invoice.contentHash)) {
      mismatches.push('contentHash');
    }
    if (record.memo.trim() !== expectedMemo) mismatches.push('memo');

    if (mismatches.length > 0) {
      throw Errors.unprocessableEntity(
        `On-chain invoice terms do not match the database (${mismatches.join(', ')}).`,
        'ONCHAIN_STATE_MISMATCH'
      );
    }

    // Persist the resolved SAC address for native XLM invoices so later
    // reconciliation knows this invoice was deliberately anchored on-chain.
    if (!invoice.tokenContractId) {
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { tokenContractId },
      });
    }

    await prisma.auditLog.create({
      data: {
        invoiceId: invoice.id,
        action: 'ONCHAIN_REGISTERED',
        fromStatus: invoice.status,
        toStatus: invoice.status,
        actorType: 'MERCHANT',
        actorId: merchantId,
        metadata: {
          transactionHash: submitted.hash,
          ledger: submitted.ledger,
          contractId: sorobanClient.getContractId(),
          onchainInvoiceId: invoice.onchainInvoiceId,
        },
      },
    });

    return {
      invoiceId: invoice.id,
      transactionHash: submitted.hash,
      ledger: submitted.ledger,
      onchain: serialiseInvoice(record),
    };
  }

  /**
   * Settles an invoice from the contract's `paid` event. This is the only
   * write path used by the reconciliation worker and the public sync endpoint:
   * the chain decides, the database follows.
   */
  async settleFromChain(invoice: InvoiceWithMerchant): Promise<ChainSettlementResult> {
    if (!invoice.onchainInvoiceId) {
      return { synced: false, reason: 'INVOICE_NOT_ANCHORED' };
    }
    if (invoice.status === InvoiceStatus.PAID) {
      return { synced: false, reason: 'ALREADY_PAID' };
    }
    if (invoice.status === InvoiceStatus.CANCELLED || invoice.status === InvoiceStatus.DRAFT) {
      return { synced: false, reason: 'NOT_SETTLEABLE' };
    }

    let settlement: SorobanSettlement | null = null;
    let rpcLookupFailed = false;
    try {
      settlement = await sorobanClient.findInvoiceSettlement(invoice.onchainInvoiceId);
    } catch (err) {
      rpcLookupFailed = true;
      logger.warn(
        { err, invoiceId: invoice.id },
        'Unable to scan Soroban events; falling back to the durable event index'
      );
    }

    // The event may have aged out of the RPC retention window. The indexer
    // stores paid events permanently, so settlement can still be proven.
    if (!settlement) {
      try {
        settlement = await eventIndexerService.getPaidEvent(invoice.onchainInvoiceId);
      } catch (err) {
        logger.warn(
          { err, invoiceId: invoice.id },
          'Durable event index lookup failed during settlement'
        );
      }
    }

    if (!settlement) {
      return {
        synced: false,
        reason: rpcLookupFailed ? 'EVENT_LOOKUP_FAILED' : 'NO_SETTLEMENT_EVENT',
      };
    }

    try {
      if (settlement.issuer !== invoice.merchant.stellarAddress) {
        throw new SorobanVerificationError(
          'PAYMENT_WRONG_RECIPIENT',
          `On-chain issuer ${settlement.issuer} does not match merchant ${invoice.merchant.stellarAddress}.`
        );
      }

      const expectedToken = resolveInvoiceToken(invoice);
      if (expectedToken && settlement.token !== expectedToken) {
        throw new SorobanVerificationError(
          'PAYMENT_WRONG_ASSET',
          `On-chain token ${settlement.token} does not match invoice token ${expectedToken}.`
        );
      }

      if (settlement.amount < invoice.amountStroops) {
        throw new SorobanVerificationError(
          'PAYMENT_UNDERPAID',
          `On-chain settlement ${settlement.amount} is below invoice amount ${invoice.amountStroops}.`
        );
      }
    } catch (err) {
      if (err instanceof SorobanVerificationError) {
        logger.error(
          { invoiceId: invoice.id, code: err.code },
          'On-chain settlement failed verification; database left unchanged'
        );
        return { synced: false, reason: err.code };
      }
      throw err;
    }

    const paidAt = settlement.ledgerClosedAt ? new Date(settlement.ledgerClosedAt) : new Date();
    const excessStroops =
      settlement.amount > invoice.amountStroops ? settlement.amount - invoice.amountStroops : 0n;

    try {
      await prisma.$transaction(async (tx) => {
        const current = await tx.invoice.findUnique({
          where: { id: invoice.id },
          select: { status: true },
        });

        if (!current || current.status === InvoiceStatus.PAID) {
          return;
        }

        const existingPayment = await tx.payment.findUnique({
          where: { txHash: settlement.txHash },
          select: { invoiceId: true },
        });

        if (existingPayment) {
          throw Errors.conflict(
            `Transaction "${settlement.txHash}" has already been redeemed for another invoice.`,
            'RESOURCE_CONFLICT'
          );
        }

        await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            status: InvoiceStatus.PAID,
            paidAt,
            onchainTxHash: settlement.txHash,
          },
        });

        await tx.payment.create({
          data: {
            invoiceId: invoice.id,
            txHash: settlement.txHash,
            paymentMethod: PaymentMethod.SOROBAN_TOKEN,
            payerAddress: settlement.payer,
            recipientAddress: settlement.issuer,
            assetIdentifier: settlement.token,
            amountStroops: settlement.amount,
            excessStroops,
            ledgerSequence: settlement.ledger,
            status: PaymentStatus.CONFIRMED,
            verifiedAt: paidAt,
          },
        });

        await tx.auditLog.create({
          data: {
            invoiceId: invoice.id,
            action: 'ONCHAIN_SETTLEMENT_SYNCED',
            fromStatus: current.status,
            toStatus: 'PAID',
            actorType: 'SYSTEM',
            actorId: 'soroban-reconciler',
            metadata: {
              transactionHash: settlement.txHash,
              ledger: settlement.ledger,
              payer: settlement.payer,
              token: settlement.token,
              amountStroops: settlement.amount.toString(),
            },
          },
        });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { synced: false, reason: 'DUPLICATE_TX_HASH' };
      }
      throw err;
    }

    logger.info(
      { invoiceId: invoice.id, txHash: settlement.txHash, ledger: settlement.ledger },
      'Invoice settled from on-chain Soroban payment event'
    );

    return {
      synced: true,
      txHash: settlement.txHash,
      payer: settlement.payer,
      amountStroops: settlement.amount.toString(),
      ledger: settlement.ledger,
    };
  }

  /**
   * Bounded batch settlement used by the reconciliation worker.
   */
  async reconcileFromChain(limit = 25): Promise<{ scanned: number; synced: number }> {
    const invoices = await prisma.invoice.findMany({
      where: {
        status: { in: [InvoiceStatus.ISSUED, InvoiceStatus.OVERDUE] },
        currencyType: { in: [CurrencyType.SOROBAN_TOKEN, CurrencyType.NATIVE_XLM] },
        onchainInvoiceId: { not: null },
        tokenContractId: { not: null },
      },
      include: { merchant: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });

    let synced = 0;
    for (const invoice of invoices) {
      try {
        const result = await this.settleFromChain(invoice);
        if (result.synced) synced += 1;
      } catch (err) {
        logger.error(
          { err, invoiceId: invoice.id },
          'Failed to reconcile invoice from Soroban state; continuing batch'
        );
      }
    }

    return { scanned: invoices.length, synced };
  }
}

export const onchainInvoiceService = new OnchainInvoiceService();
