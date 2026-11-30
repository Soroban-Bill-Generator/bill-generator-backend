<p align="center">
  <img src="https://raw.githubusercontent.com/techAlhaji/bill-generator-frontend/main/docs/assets/logo.svg" alt="StellarBills Logo" width="100" height="100" />
</p>

<h1 align="center">StellarBills — Backend REST API</h1>

<p align="center">
  <strong>Soroban-first invoicing engine: an in-repo Rust smart contract, chain-authoritative settlement verification, and a production Fastify/PostgreSQL API.</strong>
</p>

<p align="center">
  <a href="https://github.com/techAlhaji/bill-generator-backend/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/techAlhaji/bill-generator-backend/ci.yml?branch=main&label=CI%20Build" alt="CI Build" />
  </a>
  <img src="https://img.shields.io/badge/Node.js-v24%2B-green.svg" alt="Node.js v24+" />
  <img src="https://img.shields.io/badge/TypeScript-5.7%2B-blue.svg" alt="TypeScript 5.7+" />
  <img src="https://img.shields.io/badge/Fastify-v5-black.svg" alt="Fastify v5" />
  <img src="https://img.shields.io/badge/Prisma-ORM-teal.svg" alt="Prisma ORM" />
  <img src="https://img.shields.io/badge/PostgreSQL-16-blue.svg" alt="PostgreSQL 16" />
  <a href="https://techalhaji.github.io/bill-generator-frontend/">
    <img src="https://img.shields.io/badge/Docs-StellarBills%20Portal-00E5FF?style=flat&logo=gitbook&logoColor=white" alt="Unified Documentation Portal" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-Apache%202.0-green.svg" alt="License" />
  </a>
</p>

> 📖 **Live Documentation Portal:** Interactive OpenAPI explorer, hybrid verification engine specifications, and database recovery runbooks are hosted at **[https://techalhaji.github.io/bill-generator-frontend/](https://techalhaji.github.io/bill-generator-frontend/)**.

---

## 1. What is StellarBills Backend?

The **StellarBills Backend API** powers commercial invoicing, CRM directory management, PDF generation, and automated cryptographic payment reconciliation on Stellar. 

### Core Architectural Capabilities
- **Soroban Is the Source of Truth:** The `InvoiceRegistry` contract in [`contracts/invoice-registry`](./contracts/invoice-registry) stores invoice terms and executes settlement through a SEP-41 token transfer. The backend indexes chain state; it never marks an invoice paid because a client said so.
- **Proof-Based Soroban Verification:** A Soroban payment is accepted only when a successful transaction contains the contract's typed `paid` event for that exact invoice, with a matching issuer, token and amount. A transaction hash alone is rejected.
- **Chain-First Reconciliation:** A background worker and a public `POST /public/invoices/:token/sync` endpoint settle invoices from on-chain `paid` events, so payers never need to call the verification endpoint after paying.
- **Crash-Safe On-Chain Issuance:** The API prepares an unsigned `create_invoice` transaction, the merchant signs it with their own wallet, and the API submits and verifies the on-chain record against the database terms. The backend never holds merchant keys.
- **Zero Floating-Point Arithmetic:** All quantities are scaled by integer factor $10^4$ and prices/balances are stored strictly in integer base minor units (stroops or cents) using native `BigInt` to eliminate rounding errors.
- **RFC 8785 Canonical Hashing:** Computes deterministic SHA-256 digests of canonical invoice JSON, committed on-chain as the invoice `content_hash`.
- **Tamper-Evident Vector PDF Invoices:** Built-in PDFKit vector generator rendering print-ready commercial invoices with embedded QR codes and payment metadata.
- **RFC 7807 Problem Details:** Unified `application/problem+json` error reporting across all endpoints.

---

## 2. Maintainers

| Avatar | Maintainer | Role | Contact |
| :---: | :--- | :--- | :--- |
| <img src="https://github.com/techAlhaji.png" width="48" height="48" style="border-radius:50%;" /> | **Ademola (@techAlhaji)** | Lead Backend Engineer | [`ademolabuild@gmail.com`](mailto:ademolabuild@gmail.com) / GitHub: [@techAlhaji](https://github.com/techAlhaji) |

---

## 3. Technology Stack & Architecture

| Layer | Technology | Details |
| :--- | :--- | :--- |
| **HTTP Framework** | Fastify v5 | Schema validation, Helmet security headers, CORS, rate-limiting, Pino logging |
| **Database & ORM** | PostgreSQL 16 + Prisma | ACID serializable transactions, row-level locks, replay prevention |
| **Authentication** | JWT & Stellar SEP-10 | Dual authentication supporting password or Web3 cryptographic wallet challenges |
| **Soroban Contract** | Rust + `soroban-sdk` 30 | `InvoiceRegistry`: invoice storage, SEP-41 settlement, typed events, TTL bumping |
| **Contract Tests** | `soroban-sdk` testutils | 12 tests against the real host with a Stellar Asset Contract token |
| **Blockchain Clients** | `@stellar/stellar-sdk` | Soroban RPC simulations, event decoding, unsigned transaction preparation; Horizon for legacy classic settlement |
| **Validation** | Zod v3 | Strict boundary validation for addresses, hashes, UUIDs, and quantities |
| **Testing** | Vitest | Integration and unit testing with native TypeScript execution |

---

## 4. Key API Endpoints

The API is fully documented in [`openapi.yaml`](./openapi.yaml):

| Method | Endpoint | Access | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/auth/register` | Public | Merchant onboarding with email or Stellar address |
| `POST` | `/api/v1/auth/login` | Public | Standard JWT credentials authentication |
| `POST` | `/api/v1/auth/challenge` | Public | Initiates non-custodial SEP-10 wallet challenge |
| `POST` | `/api/v1/auth/verify-challenge` | Public | Verifies wallet signature and issues session |
| `GET` | `/api/v1/invoices` | Protected | Lists merchant invoices with filters and pagination |
| `POST` | `/api/v1/invoices` | Protected | Creates draft invoice with line items and math validation |
| `POST` | `/api/v1/invoices/:id/issue` | Protected | Issues invoice, creates capability URL, anchors hash |
| `GET` | `/api/v1/invoices/:id/onchain` | Protected | Reads the contract record next to the database record |
| `POST` | `/api/v1/invoices/:id/onchain/prepare-issue` | Protected | Returns an unsigned `create_invoice` XDR for the merchant to sign |
| `POST` | `/api/v1/invoices/:id/onchain/submit` | Protected | Submits the signed XDR and verifies the on-chain terms |
| `GET` | `/api/v1/invoices/:id/pdf` | Protected | Generates high-resolution vector PDF invoice |
| `GET` | `/api/v1/public/invoices/:token` | Public | Sanitized payer view (scrubs internal IDs & notes) |
| `POST` | `/api/v1/public/invoices/:token/verify-payment` | Public | Proof-based Soroban or Horizon settlement verification |
| `POST` | `/api/v1/public/invoices/:token/sync` | Public | Settles the invoice from its on-chain `paid` event |

---

## 5. Quick-Start & Local Setup

### Prerequisites
- Node.js v22+ or v24+
- PostgreSQL 15+ (local or containerized)
- Rust 1.91+ with the `wasm32v1-none` target and Stellar CLI v30+ (only for contract work)

```bash
# 1. Clone repository
git clone https://github.com/techAlhaji/bill-generator-backend.git
cd bill-generator-backend

# 2. Install dependencies
npm install

# 3. Configure environment
cp .env.example .env
# Update DATABASE_URL in .env: postgresql://user:password@localhost:5432/bill_generator

# 4. Run Prisma database migrations
npm run prisma:generate
npm run prisma:migrate:dev

# 5. Build and test the Soroban contract
npm run contract:test
npm run contract:build

# 6. Deploy the contract to testnet (funded SERVER_SIGNER_SECRET_KEY required)
SERVER_SIGNER_SECRET_KEY=S... npm run deploy:testnet
# Put the resulting contract ID in INVOICE_REGISTRY_CONTRACT_ID, then set
# SOROBAN_SIMULATION_SOURCE to a funded public key for read-only simulations.

# 7. Start development server
npm run dev

# 8. Run the backend test suite
npm test
```

### Testnet deployment

The current testnet deployment is recorded in [`deployed_contract.json`](./deployed_contract.json):
`CCPOJCFXPRZF46IYXJLLRDVMBR6J4MGNWJGLTH7XN7U3IGY7IKV66IQP` (ABI v1). The environment
templates point at this contract and at the funded simulation source.

### On-chain invoice lifecycle

1. Merchant creates and issues an invoice in the API; the canonical hash and
   `onchainInvoiceId` are derived.
2. `POST /invoices/:id/onchain/prepare-issue` returns an unsigned
   `create_invoice` transaction.
3. The merchant signs it in their wallet and posts the envelope to
   `POST /invoices/:id/onchain/submit`; the API verifies the stored issuer,
   token, amount, memo and content hash before recording the registration.
4. Payer calls `pay_invoice(payer, invoice_id)`; the contract pulls the exact
   amount and emits `("paid", invoice_id)`.
5. The payer (or a background worker) calls the verify/sync endpoint; the API
   decodes the event and settles the database.

---

## 6. Directory Structure

```
bill-generator-backend/
├── .github/
│   └── workflows/
│       └── ci.yml               # Automated build, PostgreSQL service, migrate & test
├── contracts/
│   └── invoice-registry/        # Soroban contract (Rust), tests and deploy docs
│       ├── src/lib.rs           # Invoice storage, SEP-41 settlement, events
│       └── src/test.rs          # 12 host-level tests
├── docs/
│   ├── INTEGRATION_SPEC.md      # Detailed REST API specification
│   └── PAYMENT_VERIFICATION_DESIGN.md # Proof-based verification guide
├── prisma/
│   ├── schema.prisma            # Relational PostgreSQL schema
│   └── migrations/              # Applied SQL migrations
├── scripts/
│   └── create_issues.sh         # gh script for automated community issue creation
├── src/
│   ├── config/                  # Environment validation
│   ├── db/                      # PrismaClient singleton & BigInt serializer
│   ├── errors/                  # RFC 7807 problem details
│   ├── logger/                  # Pino structured logging
│   ├── modules/
│   │   ├── auth/                # Dual auth (Password & SEP-10)
│   │   ├── clients/             # CRM client directory
│   │   ├── invoices/            # Invoicing state machine & canonical hash
│   │   ├── merchant/            # Merchant profile & settings
│   │   ├── onchain/             # Chain reads, issuance, event-driven settlement
│   │   ├── payment/             # Proof-based Soroban & Horizon verification
│   │   └── public/              # Sanitized public payer capability portal
│   ├── routes/                  # Route declarations (/api/v1)
│   ├── stellar/                 # Soroban state/event client and Horizon client
│   └── utils/                   # Zero-float math, canonical hashing, PDFKit
├── openapi.yaml                 # Complete OpenAPI 3.0.3 specification
├── CONTRIBUTING.md              # Issue claiming workflow (.take) and guidelines
├── SECURITY.md                  # Responsible disclosure policy and disclaimer
└── README.md
```

---

## 7. Contributing & Security

- **Contributing:** Read [CONTRIBUTING.md](./CONTRIBUTING.md) before submitting code. We enforce `.take` issue assignments and conventional commits.
- **Security:** Review [SECURITY.md](./SECURITY.md) for vulnerability reporting procedures.

---

## 8. Contributors

Thanks to all contributors building with StellarBills!

<a href="https://github.com/techAlhaji/bill-generator-backend/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=techAlhaji/bill-generator-backend" alt="Contributors" />
</a>

---

## 9. License

This repository is licensed under the [Apache License 2.0](./LICENSE).
