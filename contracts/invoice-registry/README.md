# InvoiceRegistry (Soroban)

Authoritative on-chain invoice registry and SEP-41 settlement layer for
StellarBills. The contract is the source of truth for invoice terms and
settlement; the REST API is an indexer and convenience layer over it.

- Soroban SDK: `30.x` (Protocol 30)
- Contract crate type: `cdylib` + `rlib`
- ABI version: `1`

## Why this contract exists

An invoice is committed on-chain with a fixed issuer, token, amount, memo and
RFC 8785 content hash. Settlement is a single contract call that moves the exact
amount through the token contract and emits a typed event. The backend can no
longer "verify" a payment by trusting a transaction hash: it must decode the
contract's `paid` event and compare it with the invoice. That removes the
previous trust gap where any successful Soroban transaction could be presented
as payment.

## Public interface

| Function | Auth | Description |
| --- | --- | --- |
| `initialize(admin)` | `admin` | One-time bootstrap; stores the admin address. |
| `get_admin()` / `admin()` | — | Returns the admin address. |
| `version()` | — | Returns the ABI version (`1`). |
| `create_invoice(issuer, invoice_id, token, amount, content_hash, memo, due_date)` | `issuer` | Registers an invoice. Rejects duplicates, non-positive amounts and memos longer than 28 bytes. |
| `pay_invoice(payer, invoice_id)` | `payer` | Transfers exactly `amount` from `payer` to `issuer` with the SEP-41 token and marks the invoice paid. Rejects paid/cancelled invoices. |
| `cancel_invoice(issuer, invoice_id)` | `issuer` | Cancels an unpaid invoice. Idempotent; only the original issuer may call it. |
| `get_invoice(invoice_id)` | — | Returns the `Invoice` record or `None`. |
| `is_paid(invoice_id)` | — | Returns whether the invoice is paid. |

`invoice_id` is `BytesN<32>`: SHA-256 of `stellar-invoice:<merchantId>:<invoiceNumber>`,
the same identifier the backend derives before issuance.

### Invoice record

```text
issuer: Address          token: Address           amount: i128
content_hash: BytesN<32> memo: String             status: Unpaid | Paid | Cancelled
payer: Option<Address>   created_at: u64          due_date: u64          paid_at: u64
```

### Events

| Topic | Data | When |
| --- | --- | --- |
| `("created", invoice_id)` | `Invoice` | Invoice registered. |
| `("paid", invoice_id)` | `PaymentEvent { payer, issuer, token, amount }` | Settlement completed. |
| `("cancelled", invoice_id)` | `Invoice` | Invoice cancelled. |

The backend only accepts a payment when the successful transaction contains a
`paid` event for the specific invoice, with matching issuer, token and an amount
at least equal to the invoice amount.

## Storage and archival

Invoice records live in persistent storage. `create`, `pay`, `cancel` and reads
extend the entry TTL to `30 * 17_280` ledgers (~30 days). Reconciliation reads
must happen before the record is archived; the backend treats a missing record
as "not registered" rather than paid.

## Build, test, deploy

Requires Rust 1.91+ and Stellar CLI v30+ (`stellar contract build` is enforced by
`soroban-sdk` 30).

```bash
# From the repository root
npm run contract:test     # 12 tests: auth, payments, replay, cancellation, rollback
npm run contract:lint     # clippy -D warnings
cargo fmt --manifest-path contracts/invoice-registry/Cargo.toml -- --check
npm run contract:build    # Stellar CLI build + optimize

# Deploy to testnet (requires a funded SERVER_SIGNER_SECRET_KEY)
npm run deploy:testnet
```

## Current testnet deployment

| Field | Value |
| --- | --- |
| Contract | `CCPOJCFXPRZF46IYXJLLRDVMBR6J4MGNWJGLTH7XN7U3IGY7IKV66IQP` |
| ABI | `1` |
| Wasm hash | `9d8f93c9f008bb2a1bfc3a9b38e1a70c1028863be62013ed4a183033353e4745` |
| Explorer | https://stellar.expert/explorer/testnet/contract/CCPOJCFXPRZF46IYXJLLRDVMBR6J4MGNWJGLTH7XN7U3IGY7IKV66IQP |
| Record | [`deployed_contract.json`](../../deployed_contract.json) |

The deployment script uploads the local Wasm, creates the contract instance,
calls `initialize(admin)`, verifies `get_admin` and `version`, and writes
`deployed_contract.json` with the new contract ID and transaction hashes.

## Test coverage

`cargo test` exercises the real Soroban host with a Stellar Asset Contract as
the settlement token:

1. `initialize` stores the admin and rejects re-initialisation.
2. `create_invoice` persists terms and records issuer auth.
3. Duplicate invoice IDs, zero/negative amounts and oversized memos are rejected.
4. A payment moves exactly the stored amount and emits the typed `paid` event.
5. An invoice can only be paid once.
6. An underfunded payer's invocation reverts state and balances.
7. Cancelled invoices cannot be paid; paid invoices cannot be cancelled.
8. Only the issuer can cancel; cancel is idempotent.
9. Unknown invoice reads return `None`/`false` without panicking.
