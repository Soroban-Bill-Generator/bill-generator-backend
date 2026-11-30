use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    xdr, Address, BytesN, Env, String, Symbol, TryFromVal,
};

struct Fixture<'a> {
    env: Env,
    client: InvoiceRegistryClient<'a>,
    contract_id: Address,
    issuer: Address,
    payer: Address,
    token: Address,
    invoice_id: BytesN<32>,
    content_hash: BytesN<32>,
}

fn setup() -> Fixture<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_700_000_000);

    let contract_id = env.register(InvoiceRegistry, ());
    let client = InvoiceRegistryClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    client.initialize(&admin);

    let issuer = Address::generate(&env);
    let payer = Address::generate(&env);

    let asset_admin = Address::generate(&env);
    let asset = env.register_stellar_asset_contract_v2(asset_admin);
    let token = asset.address();
    StellarAssetClient::new(&env, &token).mint(&payer, &100_000_000);

    let invoice_id = BytesN::from_array(&env, &[7u8; 32]);
    let content_hash = BytesN::from_array(&env, &[9u8; 32]);

    Fixture {
        env,
        client,
        contract_id,
        issuer,
        payer,
        token,
        invoice_id,
        content_hash,
    }
}

fn last_event_of(f: &Fixture) -> xdr::ContractEvent {
    f.env
        .events()
        .all()
        .filter_by_contract(&f.contract_id)
        .events()
        .last()
        .expect("expected at least one event from the contract")
        .clone()
}

fn create_default(f: &Fixture) -> Invoice {
    f.client.create_invoice(
        &f.issuer,
        &f.invoice_id,
        &f.token,
        &15_000_000,
        &f.content_hash,
        &String::from_str(&f.env, "INV-2026-0001"),
        &1_700_086_400,
    )
}

#[test]
fn initialize_sets_admin_and_rejects_double_init() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(InvoiceRegistry, ());
    let client = InvoiceRegistryClient::new(&env, &contract_id);
    let admin = Address::generate(&env);

    client.initialize(&admin);
    assert_eq!(client.get_admin(), admin);
    assert_eq!(client.admin(), admin);
    assert_eq!(client.version(), ABI_VERSION);

    assert!(client.try_initialize(&admin).is_err());
}

#[test]
fn create_invoice_persists_terms_and_requires_issuer_auth() {
    let f = setup();
    let invoice = create_default(&f);

    assert_eq!(invoice.issuer, f.issuer);
    assert_eq!(invoice.token, f.token);
    assert_eq!(invoice.amount, 15_000_000);
    assert_eq!(invoice.content_hash, f.content_hash);
    assert_eq!(invoice.status, InvoiceStatus::Unpaid);
    assert_eq!(invoice.payer, None);
    assert_eq!(invoice.created_at, 1_700_000_000);
    assert_eq!(invoice.paid_at, 0);

    // require_auth() recorded the issuer as the authorising address. Auths and
    // events belong to the most recent invocation, so inspect them before any
    // further contract call.
    let auths = f.env.auths();
    assert!(auths.iter().any(|(addr, _)| addr == &f.issuer));

    let event = last_event_of(&f);
    let xdr::ContractEventBody::V0(body) = &event.body;
    let topic: Symbol =
        Symbol::try_from_val(&f.env, &body.topics.first().unwrap().clone()).unwrap();
    let subject: BytesN<32> =
        BytesN::try_from_val(&f.env, &body.topics.get(1).unwrap().clone()).unwrap();
    assert_eq!(topic, symbol_short!("created"));
    assert_eq!(subject, f.invoice_id);

    let stored = f.client.get_invoice(&f.invoice_id).unwrap();
    assert_eq!(stored, invoice);
}

#[test]
fn duplicate_invoice_id_is_rejected() {
    let f = setup();
    create_default(&f);

    let result = f.client.try_create_invoice(
        &f.issuer,
        &f.invoice_id,
        &f.token,
        &15_000_000,
        &f.content_hash,
        &String::from_str(&f.env, "INV-2026-0001"),
        &1_700_086_400,
    );
    assert!(result.is_err());
    assert_eq!(
        f.client.get_invoice(&f.invoice_id).unwrap().amount,
        15_000_000
    );
}

#[test]
fn non_positive_amount_is_rejected() {
    let f = setup();
    let result = f.client.try_create_invoice(
        &f.issuer,
        &f.invoice_id,
        &f.token,
        &0,
        &f.content_hash,
        &String::from_str(&f.env, "INV-2026-0001"),
        &1_700_086_400,
    );
    assert!(result.is_err());
    assert_eq!(f.client.get_invoice(&f.invoice_id), None);
}

#[test]
fn memo_longer_than_28_characters_is_rejected() {
    let f = setup();
    let memo = String::from_str(&f.env, "INV-2026-0001-EXTREMELY-LONG-MEMO");
    let result = f.client.try_create_invoice(
        &f.issuer,
        &f.invoice_id,
        &f.token,
        &15_000_000,
        &f.content_hash,
        &memo,
        &1_700_086_400,
    );
    assert!(result.is_err());
}

#[test]
fn pay_invoice_transfers_exact_amount_and_marks_paid() {
    let f = setup();
    create_default(&f);

    let payer_before = TokenClient::new(&f.env, &f.token).balance(&f.payer);
    let issuer_before = TokenClient::new(&f.env, &f.token).balance(&f.issuer);

    let paid = f.client.pay_invoice(&f.payer, &f.invoice_id);

    assert_eq!(paid.status, InvoiceStatus::Paid);
    assert_eq!(paid.payer, Some(f.payer.clone()));
    assert_eq!(paid.paid_at, 1_700_000_000);

    // The `paid` event carries a typed payload with the settled amount. Read it
    // before any further contract call replaces the event buffer.
    let event = last_event_of(&f);
    let xdr::ContractEventBody::V0(body) = &event.body;
    let topic: Symbol =
        Symbol::try_from_val(&f.env, &body.topics.first().unwrap().clone()).unwrap();
    let subject: BytesN<32> =
        BytesN::try_from_val(&f.env, &body.topics.get(1).unwrap().clone()).unwrap();
    assert_eq!(topic, symbol_short!("paid"));
    assert_eq!(subject, f.invoice_id);

    let payload = PaymentEvent::try_from_val(&f.env, &body.data).unwrap();
    assert_eq!(payload.payer, f.payer);
    assert_eq!(payload.issuer, f.issuer);
    assert_eq!(payload.token, f.token);
    assert_eq!(payload.amount, 15_000_000);

    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.payer),
        payer_before - 15_000_000
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.issuer),
        issuer_before + 15_000_000
    );

    let stored = f.client.get_invoice(&f.invoice_id).unwrap();
    assert_eq!(stored.status, InvoiceStatus::Paid);
    assert!(f.client.is_paid(&f.invoice_id));
}

#[test]
fn invoice_can_only_be_paid_once() {
    let f = setup();
    create_default(&f);
    f.client.pay_invoice(&f.payer, &f.invoice_id);

    assert!(f.client.try_pay_invoice(&f.payer, &f.invoice_id).is_err());
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.payer),
        85_000_000
    );
}

#[test]
fn underfunded_payment_reverts_state_and_balance() {
    let f = setup();
    let poor_payer = Address::generate(&f.env);
    StellarAssetClient::new(&f.env, &f.token).mint(&poor_payer, &1_000);

    create_default(&f);
    assert!(f
        .client
        .try_pay_invoice(&poor_payer, &f.invoice_id)
        .is_err());

    let stored = f.client.get_invoice(&f.invoice_id).unwrap();
    assert_eq!(stored.status, InvoiceStatus::Unpaid);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&poor_payer),
        1_000
    );
}

#[test]
fn cancelled_invoice_cannot_be_paid() {
    let f = setup();
    create_default(&f);

    let cancelled = f.client.cancel_invoice(&f.issuer, &f.invoice_id);
    assert_eq!(cancelled.status, InvoiceStatus::Cancelled);

    assert!(f.client.try_pay_invoice(&f.payer, &f.invoice_id).is_err());
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.payer),
        100_000_000
    );
}

#[test]
fn only_issuer_can_cancel_and_paid_invoices_are_terminal() {
    let f = setup();
    create_default(&f);

    let stranger = Address::generate(&f.env);
    assert!(f
        .client
        .try_cancel_invoice(&stranger, &f.invoice_id)
        .is_err());

    f.client.pay_invoice(&f.payer, &f.invoice_id);
    assert!(f
        .client
        .try_cancel_invoice(&f.issuer, &f.invoice_id)
        .is_err());
    assert_eq!(
        f.client.get_invoice(&f.invoice_id).unwrap().status,
        InvoiceStatus::Paid
    );
}

#[test]
fn cancel_is_idempotent() {
    let f = setup();
    create_default(&f);
    f.client.cancel_invoice(&f.issuer, &f.invoice_id);
    let again = f.client.cancel_invoice(&f.issuer, &f.invoice_id);
    assert_eq!(again.status, InvoiceStatus::Cancelled);
}

#[test]
fn unknown_invoice_reads_are_safe() {
    let f = setup();
    assert_eq!(f.client.get_invoice(&f.invoice_id), None);
    assert!(!f.client.is_paid(&f.invoice_id));
    assert!(f.client.try_pay_invoice(&f.payer, &f.invoice_id).is_err());
}
