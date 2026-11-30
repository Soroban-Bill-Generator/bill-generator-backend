import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { env } from '../../config/env.js';
import { logger } from '../../logger/index.js';
import {
  IndexedContractEvent,
  SorobanSettlement,
  sorobanClient,
} from '../../stellar/soroban.client.js';

const CURSOR_ID = 1;
const INITIAL_LOOKBACK_LEDGERS = 9_000;

function asRecord(payload: Prisma.JsonValue | null): Record<string, unknown> {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}

export class EventIndexerService {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;

  /**
   * Persists every registry event in a ledger range into PostgreSQL. Events are
   * idempotent by their RPC id, so overlapping or repeated runs are safe.
   */
  async backfill(fromLedger: number, toLedger: number): Promise<number> {
    if (fromLedger > toLedger) return 0;

    const events = await sorobanClient.getContractEvents(fromLedger, toLedger);
    if (events.length === 0) return 0;

    await prisma.sorobanEvent.createMany({
      data: events.map((event: IndexedContractEvent) => ({
        id: event.id,
        contractId: event.contractId,
        ledger: event.ledger,
        txHash: event.txHash,
        name: event.name,
        invoiceId: event.invoiceId,
        ledgerClosedAt: event.ledgerClosedAt ? new Date(event.ledgerClosedAt) : null,
        payload: event.payload as Prisma.InputJsonValue,
      })),
      skipDuplicates: true,
    });

    return events.length;
  }

  /**
   * Advances the durable cursor from the last indexed ledger to the latest
   * ledger. The cursor is only advanced after events are committed, so a
   * transient failure causes the same range to be retried.
   */
  async pollOnce(): Promise<number> {
    if (this.isRunning) return 0;
    this.isRunning = true;

    try {
      const latest = await sorobanClient.getLatestLedger();
      let cursor = await prisma.indexerCursor.findUnique({ where: { id: CURSOR_ID } });

      if (!cursor) {
        const start = Math.max(1, latest - INITIAL_LOOKBACK_LEDGERS);
        cursor = await prisma.indexerCursor.create({
          data: { id: CURSOR_ID, lastLedger: start - 1 },
        });
      }

      const from = cursor.lastLedger + 1;
      if (from > latest) return 0;

      const stored = await this.backfill(from, latest);
      await prisma.indexerCursor.update({
        where: { id: CURSOR_ID },
        data: { lastLedger: latest },
      });

      if (stored > 0) {
        logger.info({ from, to: latest, stored }, 'Indexed Soroban invoice events');
      }
      return stored;
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Durable replacement for RPC event lookups. Used when the settlement event
   * has aged out of the RPC retention window.
   */
  async getPaidEvent(invoiceIdHex: string): Promise<SorobanSettlement | null> {
    const invoiceId = `0x${invoiceIdHex.replace(/^0x/i, '').toLowerCase()}`;
    const event = await prisma.sorobanEvent.findFirst({
      where: { invoiceId, name: 'paid' },
      orderBy: { ledger: 'desc' },
    });

    if (!event) return null;
    const payload = asRecord(event.payload);
    if (!payload.payer || !payload.issuer || !payload.token || payload.amount === undefined) {
      return null;
    }

    return {
      txHash: event.txHash,
      ledger: event.ledger,
      ledgerClosedAt: event.ledgerClosedAt ? event.ledgerClosedAt.toISOString() : null,
      payer: String(payload.payer),
      issuer: String(payload.issuer),
      token: String(payload.token),
      amount: BigInt(String(payload.amount)),
    };
  }

  start(intervalMs = env.SOROBAN_EVENT_INDEXER_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.pollOnce().catch((err) => {
        logger.warn({ err }, 'Soroban event indexer cycle failed; will retry');
      });
    }, intervalMs);
    logger.info({ intervalMs }, 'Durable Soroban event indexer started');
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      logger.info('Durable Soroban event indexer stopped');
    }
  }
}

export const eventIndexerService = new EventIndexerService();
