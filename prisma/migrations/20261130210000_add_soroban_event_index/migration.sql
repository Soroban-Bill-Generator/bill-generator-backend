-- CreateTable
CREATE TABLE "soroban_events" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "txHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "invoiceId" TEXT,
    "ledgerClosedAt" TIMESTAMP(3),
    "payload" JSONB NOT NULL,
    "indexedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "soroban_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "indexer_cursors" (
    "id" INTEGER NOT NULL,
    "lastLedger" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "indexer_cursors_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "soroban_events_invoiceId_name_idx" ON "soroban_events"("invoiceId", "name");

-- CreateIndex
CREATE INDEX "soroban_events_ledger_idx" ON "soroban_events"("ledger");
