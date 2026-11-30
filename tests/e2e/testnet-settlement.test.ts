/**
 * Real testnet E2E: registers an invoice in the deployed InvoiceRegistry,
 * pays it with a second funded account, and verifies the API settles from the
 * contract's paid event.
 *
 * Opt-in because it needs network access, a funded account and a deployment:
 *
 *   RUN_TESTNET_E2E=true \
 *   DATABASE_URL=postgresql://... JWT_SECRET=<32+ chars> \
 *   INVOICE_REGISTRY_CONTRACT_ID=CC... \
 *   SOROBAN_SIMULATION_SOURCE=G... \
 *   npm run test:e2e
 *
 * The merchant and payer accounts are generated and funded through Friendbot
 * on every run; no secret keys are stored.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { buildApp } from '../../src/app.js';
import { prisma } from '../../src/db/prisma.js';
import { env } from '../../src/config/env.js';

const RUN_E2E = process.env.RUN_TESTNET_E2E === 'true';
const FRIENDBOT = 'https://friendbot.stellar.org';
const NETWORK_PASSPHRASE = Networks.TESTNET;

async function fund(pub: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(pub)}`);
  if (!res.ok) {
    throw new Error(`Friendbot funding failed for ${pub}: HTTP ${res.status}`);
  }
  await res.json();
}

async function waitForAccount(server: rpc.Server, pub: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    try {
      await server.getAccount(pub);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  throw new Error(`Account ${pub} was not funded in time`);
}

async function waitForSuccess(server: rpc.Server, hash: string): Promise<number> {
  for (let i = 0; i < 40; i++) {
    const raw = await (server as any)._getTransaction(hash);
    if (raw.status === 'SUCCESS') return raw.ledger;
    if (raw.status === 'FAILED') throw new Error(`Transaction ${hash} failed on-chain`);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  throw new Error(`Transaction ${hash} did not finalize in time`);
}

describe.skipIf(!RUN_E2E)('Testnet end-to-end Soroban settlement', () => {
  const appPromise = buildApp();
  let app: Awaited<typeof appPromise>;
  let server: rpc.Server;
  let merchant: Keypair;
  let payer: Keypair;
  let merchantToken = '';
  let clientId = '';
  let invoice: any;
  let onchainInvoiceId = '';
  let onchainIdScVal: xdr.ScVal;

  beforeAll(async () => {
    app = await appPromise;
    await app.ready();
    server = new rpc.Server(env.SOROBAN_RPC_URL);

    merchant = Keypair.random();
    payer = Keypair.random();
    await Promise.all([fund(merchant.publicKey()), fund(payer.publicKey())]);
    await Promise.all([
      waitForAccount(server, merchant.publicKey()),
      waitForAccount(server, payer.publicKey()),
    ]);

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: `e2e_${Date.now()}@example.com`,
        password: 'Password123!',
        businessName: 'E2E Soroban Merchant',
        stellarAddress: merchant.publicKey(),
      },
    });
    expect(reg.statusCode).toBe(201);
    merchantToken = JSON.parse(reg.payload).data.token;

    const clientRes = await app.inject({
      method: 'POST',
      url: '/api/v1/clients',
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: { name: 'E2E Payer', email: `payer_${Date.now()}@example.com` },
    });
    clientId = JSON.parse(clientRes.payload).data.id;

    const tokenContractId = Asset.native().contractId(NETWORK_PASSPHRASE);
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invoices',
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: {
        clientId,
        currencyType: 'SOROBAN_TOKEN',
        assetCode: 'XLM',
        tokenContractId,
        issueDate: '2026-11-30',
        dueDate: '2099-12-31',
        items: [
          { description: 'Testnet settlement', quantityScale4: '10000', unitPriceMinor: '10000000' },
        ],
      },
    });
    expect(createRes.statusCode).toBe(201);
    invoice = JSON.parse(createRes.payload).data;

    const issueRes = await app.inject({
      method: 'POST',
      url: `/api/v1/invoices/${invoice.id}/issue`,
      headers: { authorization: `Bearer ${merchantToken}` },
    });
    expect(issueRes.statusCode).toBe(200);
    onchainInvoiceId = JSON.parse(issueRes.payload).data.onchainInvoiceId;
    onchainIdScVal = xdr.ScVal.scvBytes(Buffer.from(onchainInvoiceId.slice(2), 'hex'));
  }, 180_000);

  afterAll(async () => {
    if (merchantToken) {
      await prisma.auditLog.deleteMany({
        where: { invoice: { merchant: { email: { contains: 'e2e_' } } } },
      });
      await prisma.payment.deleteMany({
        where: { invoice: { merchant: { email: { contains: 'e2e_' } } } },
      });
      await prisma.invoiceItem.deleteMany({
        where: { invoice: { merchant: { email: { contains: 'e2e_' } } } },
      });
      await prisma.invoice.deleteMany({
        where: { merchant: { email: { contains: 'e2e_' } } },
      });
      await prisma.client.deleteMany({ where: { merchant: { email: { contains: 'e2e_' } } } });
      await prisma.merchant.deleteMany({ where: { email: { contains: 'e2e_' } } });
    }
    if (app) await app.close();
    await prisma.$disconnect();
  }, 60_000);

  it(
    'registers, pays and reconciles an invoice from the contract event',
    async () => {
      const prepareRes = await app.inject({
        method: 'POST',
        url: `/api/v1/invoices/${invoice.id}/onchain/prepare-issue`,
        headers: { authorization: `Bearer ${merchantToken}` },
      });
      expect(prepareRes.statusCode).toBe(200);
      const prepared = JSON.parse(prepareRes.payload).data;

      const registrationTx = TransactionBuilder.fromXDR(
        prepared.xdr,
        NETWORK_PASSPHRASE
      ) as ReturnType<typeof TransactionBuilder.fromXDR> & { sign: (k: Keypair) => void };
      registrationTx.sign(merchant);
      const registrationHash = await server.sendTransaction(registrationTx);
      const registrationLedger = await waitForSuccess(server, registrationHash.hash);
      expect(registrationLedger).toBeGreaterThan(0);

      const submitRes = await app.inject({
        method: 'POST',
        url: `/api/v1/invoices/${invoice.id}/onchain/submit`,
        headers: { authorization: `Bearer ${merchantToken}` },
        payload: { signedXdr: registrationTx.toXDR() },
      });
      expect(submitRes.statusCode).toBe(201);
      expect(JSON.parse(submitRes.payload).data.onchain.issuer).toBe(merchant.publicKey());

      const onchain = await app.inject({
        method: 'GET',
        url: `/api/v1/invoices/${invoice.id}/onchain`,
        headers: { authorization: `Bearer ${merchantToken}` },
      });
      expect(onchain.statusCode).toBe(200);
      expect(JSON.parse(onchain.payload).data.registered).toBe(true);
      expect(JSON.parse(onchain.payload).data.onchain.amount).toBe('10000000');

      const payerAccount = await server.getAccount(payer.publicKey());
      const contract = new Contract(env.INVOICE_REGISTRY_CONTRACT_ID);
      const paymentTx = new TransactionBuilder(payerAccount, {
        fee: BASE_FEE,
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(
          contract.call(
            'pay_invoice',
            Address.fromString(payer.publicKey()).toScVal(),
            onchainIdScVal
          )
        )
        .setTimeout(120)
        .build();

      const preparedPayment = await server.prepareTransaction(paymentTx);
      preparedPayment.sign(payer);
      const sent = await server.sendTransaction(preparedPayment);
      await waitForSuccess(server, sent.hash);

      // RPC event indexing may lag finality briefly; poll the sync endpoint.
      let synced: any = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        const syncRes = await app.inject({
          method: 'POST',
          url: `/api/v1/public/invoices/${invoice.publicToken}/sync`,
        });
        expect(syncRes.statusCode).toBe(200);
        synced = JSON.parse(syncRes.payload).data;
        if (synced.synced) break;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      expect(synced, JSON.stringify(synced)).toMatchObject({ status: 'PAID' });
      expect(synced.synced).toBe(true);
      expect(synced.txHash).toBe(sent.hash);

      const stored = await prisma.invoice.findUnique({ where: { id: invoice.id } });
      expect(stored?.status).toBe('PAID');
      expect(stored?.onchainTxHash).toBe(sent.hash);

      const payment = await prisma.payment.findUnique({ where: { txHash: sent.hash } });
      expect(payment?.status).toBe('CONFIRMED');
      expect(payment?.amountStroops).toBe(10_000_000n);
      expect(payment?.payerAddress).toBe(payer.publicKey());
    },
    300_000
  );
});
