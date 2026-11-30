#![no_std]
// Contract entry points are a fixed, documented ABI; grouping their arguments
// into a struct would change the wire format clients depend on.
#![allow(clippy::too_many_arguments)]
// The legacy `Events::publish` API is kept because the backend and indexers
// decode the stable topic tuple `(event_name, invoice_id)` plus the typed
// payload. It remains supported by the host on Protocol 30.
#![allow(deprecated)]

//! InvoiceRegistry — the on-chain settlement layer for StellarBills.
//!
//! The contract is the authoritative record for invoice terms and settlement.
//! An invoice is created by the merchant (issuer) with a fixed SEP-41 token,
//! amount and RFC 8785 content hash. A payer settles it by calling
//! `pay_invoice`, which pulls the exact amount from the payer into the issuer
//! with the token contract's `transfer` and marks the invoice paid. The backend
//! never decides settlement: it reads this contract's storage and events.
//!
//! Invariants enforced on-chain:
//! * Only the issuer may create or cancel an invoice.
//! * Only the payer may authorise their own payment.
//! * An invoice settles exactly once, for exactly its stored amount.
//! * A cancelled invoice can never be paid.
//! * Invoice identifiers are unique and immutable.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, token,
    Address, BytesN, Env, String,
};

/// Ledgers are ~5 seconds on Stellar. These TTL values keep invoice records
/// readable for roughly 30 days after the last touch.
const DAY_IN_LEDGERS: u32 = 17_280;
const BUMP_THRESHOLD: u32 = DAY_IN_LEDGERS;
const BUMP_AMOUNT: u32 = 30 * DAY_IN_LEDGERS;

/// ABI version returned by `version`, used by the backend to detect a
/// compatible deployment before trusting reads.
const ABI_VERSION: u32 = 1;

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum InvoiceStatus {
    Unpaid = 0,
    Paid = 1,
    Cancelled = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    /// Merchant address that receives the settlement.
    pub issuer: Address,
    /// SEP-41 token contract used for settlement.
    pub token: Address,
    /// Exact amount, in the token's base units (stroops for 7-decimal assets).
    pub amount: i128,
    /// SHA-256 of the RFC 8785 canonical invoice JSON.
    pub content_hash: BytesN<32>,
    /// Human-readable invoice number, at most 28 characters.
    pub memo: String,
    pub status: InvoiceStatus,
    /// Set exactly once, when the invoice is paid.
    pub payer: Option<Address>,
    pub created_at: u64,
    pub due_date: u64,
    /// Ledger timestamp of settlement, or 0 while unpaid.
    pub paid_at: u64,
}

/// Payload of the `paid` contract event. Kept as a typed struct so indexers and
/// the backend decode a stable schema instead of guessing at XDR layout.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentEvent {
    pub payer: Address,
    pub issuer: Address,
    pub token: Address,
    pub amount: i128,
}

#[contracttype]
pub enum DataKey {
    Admin,
    Invoice(BytesN<32>),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidAmount = 3,
    InvoiceExists = 4,
    InvoiceNotFound = 5,
    AlreadyPaid = 6,
    InvoiceCancelled = 7,
    NotIssuer = 8,
    MemoTooLong = 9,
}

#[contract]
pub struct InvoiceRegistry;

#[contractimpl]
impl InvoiceRegistry {
    /// One-time contract bootstrap. `admin` may pause nothing today but owns
    /// future upgrades and is exposed for operational verification.
    pub fn initialize(env: Env, admin: Address) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic_with_error!(&env, Error::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        bump_instance(&env);
    }

    /// Returns the configured admin address.
    pub fn get_admin(env: Env) -> Address {
        read_admin(&env)
    }

    /// Alias kept for clients that use the shorter name.
    pub fn admin(env: Env) -> Address {
        read_admin(&env)
    }

    /// Contract ABI version. Bumped whenever the storage/event schema changes.
    pub fn version() -> u32 {
        ABI_VERSION
    }

    /// Registers an invoice on-chain. The issuer must authorise the call, which
    /// prevents third parties from registering invoices that pay out to
    /// themselves.
    pub fn create_invoice(
        env: Env,
        issuer: Address,
        invoice_id: BytesN<32>,
        token: Address,
        amount: i128,
        content_hash: BytesN<32>,
        memo: String,
        due_date: u64,
    ) -> Result<Invoice, Error> {
        issuer.require_auth();

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if memo.len() > 28 {
            return Err(Error::MemoTooLong);
        }

        let key = DataKey::Invoice(invoice_id.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::InvoiceExists);
        }

        let invoice = Invoice {
            issuer,
            token,
            amount,
            content_hash,
            memo,
            status: InvoiceStatus::Unpaid,
            payer: None,
            created_at: env.ledger().timestamp(),
            due_date,
            paid_at: 0,
        };

        env.storage().persistent().set(&key, &invoice);
        bump_persistent(&env, &key);
        bump_instance(&env);

        env.events()
            .publish((symbol_short!("created"), invoice_id), invoice.clone());

        Ok(invoice)
    }

    /// Settles an unpaid invoice. The contract pulls the exact stored amount
    /// from the payer with the SEP-41 `transfer`, so a client can never pay a
    /// different amount than the one the merchant committed to.
    pub fn pay_invoice(env: Env, payer: Address, invoice_id: BytesN<32>) -> Result<Invoice, Error> {
        payer.require_auth();

        let key = DataKey::Invoice(invoice_id.clone());
        let mut invoice: Invoice = match env.storage().persistent().get(&key) {
            Some(invoice) => invoice,
            None => return Err(Error::InvoiceNotFound),
        };

        match invoice.status {
            InvoiceStatus::Paid => return Err(Error::AlreadyPaid),
            InvoiceStatus::Cancelled => return Err(Error::InvoiceCancelled),
            InvoiceStatus::Unpaid => {}
        }

        // Checks-effects-interactions: persist the paid state before the
        // external token call. A failed transfer reverts the whole invocation.
        invoice.status = InvoiceStatus::Paid;
        invoice.payer = Some(payer.clone());
        invoice.paid_at = env.ledger().timestamp();
        env.storage().persistent().set(&key, &invoice);

        token::Client::new(&env, &invoice.token).transfer(&payer, &invoice.issuer, &invoice.amount);

        bump_persistent(&env, &key);
        bump_instance(&env);

        env.events().publish(
            (symbol_short!("paid"), invoice_id),
            PaymentEvent {
                payer,
                issuer: invoice.issuer.clone(),
                token: invoice.token.clone(),
                amount: invoice.amount,
            },
        );

        Ok(invoice)
    }

    /// Cancels an unpaid invoice. Only its issuer may do so, and cancelling is
    /// idempotent for already-cancelled invoices.
    pub fn cancel_invoice(
        env: Env,
        issuer: Address,
        invoice_id: BytesN<32>,
    ) -> Result<Invoice, Error> {
        issuer.require_auth();

        let key = DataKey::Invoice(invoice_id.clone());
        let mut invoice: Invoice = match env.storage().persistent().get(&key) {
            Some(invoice) => invoice,
            None => return Err(Error::InvoiceNotFound),
        };

        if invoice.issuer != issuer {
            return Err(Error::NotIssuer);
        }
        if invoice.status == InvoiceStatus::Paid {
            return Err(Error::AlreadyPaid);
        }
        if invoice.status == InvoiceStatus::Cancelled {
            return Ok(invoice);
        }

        invoice.status = InvoiceStatus::Cancelled;
        env.storage().persistent().set(&key, &invoice);
        bump_persistent(&env, &key);

        env.events()
            .publish((symbol_short!("cancelled"), invoice_id), invoice.clone());

        Ok(invoice)
    }

    /// Reads an invoice record. Returns `None` for unknown identifiers so the
    /// backend can distinguish "not registered" from an RPC failure.
    pub fn get_invoice(env: Env, invoice_id: BytesN<32>) -> Option<Invoice> {
        let key = DataKey::Invoice(invoice_id);
        let value = env.storage().persistent().get(&key);
        if value.is_some() {
            bump_persistent(&env, &key);
        }
        value
    }

    /// Convenience read used by payment flows and integration checks.
    pub fn is_paid(env: Env, invoice_id: BytesN<32>) -> bool {
        match Self::get_invoice(env, invoice_id) {
            Some(invoice) => invoice.status == InvoiceStatus::Paid,
            None => false,
        }
    }
}

fn read_admin(env: &Env) -> Address {
    match env.storage().instance().get(&DataKey::Admin) {
        Some(admin) => admin,
        None => panic_with_error!(env, Error::NotInitialized),
    }
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(BUMP_THRESHOLD, BUMP_AMOUNT);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, BUMP_THRESHOLD, BUMP_AMOUNT);
}

#[cfg(test)]
mod test;
