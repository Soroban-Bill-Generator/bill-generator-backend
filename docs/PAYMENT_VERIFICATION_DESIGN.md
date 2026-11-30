# Stellar & Soroban Payment Verification Engine — Architectural Design & Limitations

**Repository:** `bill-generator-backend`  
**Document Version:** 2.0.0  
**Target Runtimes:** Soroban Protocol 30 RPC & Stellar Horizon API  
**On-chain contract:** [`contracts/invoice-registry`](../contracts/invoice-registry)  

---

## 1. Executive Summary & Zero-Trust Architecture

The **Stellar Bill Generator Payment Verification Engine** is an off-chain settlement verification subsystem engineered to provide cryptographic finality for invoice settlements across the Stellar network.

### Zero-Trust Core Invariant
Frontend client applications and payer wallets are treated as untrusted runtime environments. State transitions from `ISSUED` or `OVERDUE` to `PAID` are **never executed based on client assertions or optimistic UI events**. The backend independently queries trusted Stellar Horizon nodes and Soroban RPC servers, verifies ledger finality, inspects operations, and enforces mathematical consistency.

```mermaid
sequenceDiagram
    autonumber
    actor Payer as Payer Wallet
    participant API as Backend REST API (/verify-payment)
    participant DB as PostgreSQL (ACID)
    participant Horizon as Stellar Horizon Node
    participant RPC as Soroban RPC Node

    Payer->>API: POST /api/v1/public/invoices/:token/verify-payment { txHash, paymentMethod }
    
    API->>DB: Check if txHash already exists in `payments` (Idempotency)
    alt Hash Already Redeemed for Another Invoice
        API-->>Payer: 409 Conflict (RESOURCE_CONFLICT)
    else Hash Already Verified for THIS Invoice
        API-->>Payer: 200 OK (CONFIRMED Idempotent)
    else Fresh Hash
        API->>DB: Lock Invoice Record (Row Lock)
        
        alt paymentMethod == STELLAR_CLASSIC
            API->>Horizon: GET /transactions/:txHash & /operations
            API->>API: Verify status == true, ledger > 0, memo == invoice.memoText
            API->>API: Verify recipient == merchant.stellarAddress
            API->>API: Verify asset == invoice.assetCode
            API->>API: Parse amount into stroops (zero floating-point)
        else paymentMethod == SOROBAN_TOKEN
            API->>RPC: getTransaction(txHash)
            API->>API: Assert status == SUCCESS and ledger > 0
            API->>RPC: getEvents(contract, paid, ledger)
            API->>API: Require paid event for THIS invoice_id in THIS tx
            API->>API: Compare event issuer, token and amount to invoice
        end

        alt Verification Succeeded (transferred >= required)
            API->>DB: INSERT payments (status: CONFIRMED)
            API->>DB: UPDATE invoices (status: PAID, paidAt: now())
            API->>DB: INSERT audit_logs (action: PAYMENT_CONFIRMED)
            API-->>Payer: 200 OK (CONFIRMED)
        else Underpaid (transferred < required)
            API->>DB: INSERT payments (status: UNDERPAID)
            API-->>Payer: 422 Unprocessable Entity (PAYMENT_UNDERPAID)
        else Validation Failed (wrong recipient/asset/memo)
            API-->>Payer: 422 Unprocessable Entity (PAYMENT_WRONG_*)
        end
    end
```

---

## 2. Dual Settlement Verification Pipelines

The verification engine provides two decoupled, protocol-specific verification pipelines:

### 2.1 Pipeline A: Stellar Classic L1 Transfers (Horizon API)
For native XLM and classic issued assets (e.g. USDC trustlines):
1. **Transaction Existence & Status:**
   - Query `GET /transactions/:txHash`.
   - Assert `transaction.successful === true`.
   - Assert `transaction.ledger_attr > 0` (finalized in closed ledger).
2. **Memo Identifier Matching:**
   - Payer transactions must attach a `MEMO_TEXT` matching `invoice.memoText`.
   - Protects against ambiguity when a merchant receives multiple identical payments.
3. **Operation Traversal & Matching:**
   - Query `GET /transactions/:txHash/operations`.
   - Inspect operations of type `payment`, `path_payment_strict_receive`, and `path_payment_strict_send`.
   - Verify `destination === merchant.stellarAddress`.
4. **Asset Identity Verification:**
   - For native XLM: `asset_type === 'native'`.
   - For classic assets: `asset_code === invoice.assetCode` and `asset_issuer === invoice.assetIssuer`.
5. **Zero-Float String Parsing:**
   - Horizon amounts are formatted as decimal strings with up to 7 decimal places (e.g. `"100.5000000"`).
   - String-to-BigInt conversion:
     $$\text{stroops} = \text{BigInt}(\text{whole}) \times 10^7 + \text{BigInt}(\text{fraction padded to 7 digits})$$

### 2.2 Pipeline B: Soroban InvoiceRegistry Settlements (Soroban RPC)

Every Soroban-denominated invoice is first registered in the in-repo
`InvoiceRegistry` contract. Registration is non-custodial:

1. `POST /invoices/:id/onchain/prepare-issue` builds an unsigned
   `create_invoice(issuer, invoice_id, token, amount, content_hash, memo, due_date)`
   transaction, using the merchant's Stellar address as source and issuer.
2. The merchant signs it in their wallet; the backend never sees a merchant key.
3. `POST /invoices/:id/onchain/submit` submits the envelope, reads `get_invoice`
   back through simulation, and rejects the registration unless issuer, token,
   amount, memo and content hash all equal the database record.

Settlement verification then follows this sequence:

1. **RPC Invocation Status:**
   - Query `sorobanServer.getTransaction(txHash)`.
   - Require `status === SUCCESS` and `ledger > 0`.
2. **Proof of the Specific Settlement:**
   - Query `sorobanServer.getEvents` for the contract and the `paid` topic at the
     transaction's ledger.
   - Require an event whose `txHash` equals the submitted transaction, whose
     second topic equals the canonical 32-byte `invoice_id`, and whose
     `inSuccessfulContractCall` flag is true.
   - A successful transaction for a different invoice, or one with no `paid`
     event, is rejected even though the transaction itself succeeded.
3. **Typed Payload Verification:**
   - Decode `PaymentEvent { payer, issuer, token, amount }` from the event.
   - Require `issuer === merchant.stellarAddress`, the token to equal the
     invoice's SEP-41 token (or its Stellar Asset Contract address for XLM), and
     `amount >= invoice.amountStroops`.
4. **Contract-Enforced Amount:**
   - `pay_invoice` reads the amount from persistent storage and calls the
     token's `transfer(payer, issuer, amount)` itself. A client cannot choose a
     different amount, and a failed transfer reverts the paid state.

### 2.3 Chain-First Reconciliation

A payer does not need to call the API after paying. The public
`POST /public/invoices/:token/sync` endpoint and the background reconciliation
worker scan the contract's `paid` events and settle the database from them. This
makes the contract, not the client, the trigger for the `PAID` transition.

To make settlement durable, a background indexer polls the registry, stores every
`created`/`paid`/`cancelled` event in PostgreSQL (`soroban_events`) and advances a
persisted ledger cursor (`indexer_cursors`) only after the batch commits. If the
RPC retention window no longer contains a payment, settlement falls back to the
durable `paid` row, so a payment cannot be lost because a node pruned history.
`npm run events:index` performs the same poll on demand. RPC event indexing can
lag finality by a few seconds, so clients retry `/sync` until `synced` is true.

---

## 3. Idempotency, Race Conditions & Replay Protection

Payment replay attacks and concurrent verification requests are prevented through layered database constraints:

1. **Unique Transaction Hash Constraint:**
   - The PostgreSQL `payments` table enforces `UNIQUE(tx_hash)`.
   - It is physically impossible for the same transaction hash to be inserted twice into the database.
2. **Row-Level Transaction Isolation:**
   - Payment verification runs inside a serializable database transaction with row locks on the `invoices` table.
   - If two concurrent requests submit the same `txHash`, the second request detects the existing payment record and returns an idempotent `200 OK` (if for the same invoice) or a `409 Conflict` (if attempting to reuse the hash on another invoice).
3. **State Machine Immutability:**
   - Once an invoice transitions to `PAID`, its state is strictly terminal and immutable.

---

## 4. Underpayment, Overpayment & Failure Handling

| Scenario | State Machine Action | Database Action | API Response |
| :--- | :--- | :--- | :--- |
| **Full Payment** | `ISSUED` $\to$ `PAID` | Payment inserted as `CONFIRMED`. `paidAt` recorded. | `200 OK` (`CONFIRMED`) |
| **Overpayment** | `ISSUED` $\to$ `PAID` | Payment inserted as `CONFIRMED`. `excessStroops` recorded for refund/accounting. | `200 OK` (`CONFIRMED`) |
| **Underpayment** | Retains current status (`ISSUED` or `OVERDUE`) | Payment attempt inserted as `UNDERPAID` with shortfall audit notes. | `422 Unprocessable Entity` (`PAYMENT_UNDERPAID`) |
| **Wrong Memo** | No status change | No payment record inserted. | `422 Unprocessable Entity` (`PAYMENT_WRONG_MEMO`) |
| **Wrong Destination** | No status change | No payment record inserted. | `422 Unprocessable Entity` (`PAYMENT_WRONG_RECIPIENT`) |
| **Wrong Asset** | No status change | No payment record inserted. | `422 Unprocessable Entity` (`PAYMENT_WRONG_ASSET`) |
| **Missing / Unsettled Tx**| No status change | No payment record inserted. | `422 Unprocessable Entity` (`TRANSACTION_NOT_FOUND`) |
| **Replay Attempt** | No status change | Insertion rejected by constraint. | `409 Conflict` (`RESOURCE_CONFLICT`) |

---

## 5. Documented Limitations & Edge Cases

### 5.1 Horizon Node Pruning & History Retention
- **Limitation:** Public Stellar Horizon nodes may prune transaction and operation histories beyond a certain retention horizon (typically several months to a year).
- **Mitigation:** In production, enterprise deployments should utilize dedicated Horizon archive instances or store permanent cryptographic proof (ledger sequence, close timestamp, transaction hash, and parsed metadata) locally in PostgreSQL.

### 5.2 Multi-Operation Transactions
- **Limitation:** On the Stellar Classic path, if a payer bundles multiple payments to the merchant within a single transaction, the verification engine locates the first matching operation whose amount satisfies the invoice.
- **Guidance:** Payers are instructed to submit dedicated transactions per invoice. Soroban settlement is inherently per-invoice because `pay_invoice` takes exactly one `invoice_id` and events are matched by that identifier.

### 5.3 Network Latency & Soroban RPC Finality
- **Limitation:** Soroban RPC transactions may take 3–5 seconds to finalize into a closed ledger. Submitting `/verify-payment` immediately after client wallet submission may return `TRANSACTION_PENDING`.
- **Mitigation:** Retry with backoff, or call `POST /public/invoices/:token/sync`; once the ledger closes, the `paid` event is authoritative and settlement does not depend on the payer retrying.

### 5.4 Soroban Contract State TTL
- **Limitation:** Soroban persistent storage entries are subject to Protocol 30 State Archival / TTL expiration if not renewed before `LEDGER_THRESHOLD` (~1 day).
- **Mitigation:** The `InvoiceRegistry` contract extends entry TTL to `518,400` ledgers (~30 days) on every create, pay, cancel and `get_invoice` call. Archived records are reported as unreadable rather than silently treated as unpaid; re-registration is rejected by identifier uniqueness while the record exists.

### 5.5 Event Retention Window
- **Limitation:** Soroban RPC nodes retain contract events for a bounded ledger window. Reconciliation scans `DEFAULT_EVENT_LOOKBACK_LEDGERS = 17_280` by default, in 10,000-ledger chunks.
- **Mitigation:** The durable event indexer persists every lifecycle event and cursor in PostgreSQL, and settlement falls back to the stored `paid` event when RPC lookup returns nothing. `npm run events:index` can be run from cron as an additional safety net. Events emitted before the indexer's first run and already pruned from RPC cannot be recovered from the chain; the contract's persistent invoice record remains readable while its TTL is maintained.
