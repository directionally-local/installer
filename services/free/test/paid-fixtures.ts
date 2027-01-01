import assert from "node:assert/strict";
import type { GitHubUserFixture, Service } from "./harness.js";

/**
 * dl.new's paid launch in tests: a small stateful Stripe (Checkout Sessions, subscriptions,
 * customers, invoices, refunds, the portal) behind the harness's fetch, and helpers that walk a
 * person through pay → account. Nothing leaves the process.
 */

export const WEBHOOK_SECRET = "whsec_test_paid_0123456789";
export const PRICES = {
  lite: "price_lite123",
  starter: "price_starter123",
  plus: "price_plus123",
  max: "price_max123",
  fast20: "price_fast20123",
  fast60: "price_fast60123",
  fast129: "price_fast129123",
  fast500: "price_fast500123",
} as const;
export const PAID_VARS = {
  OPEN_ADMISSION: "true",
  LUMINAL_API_KEY: "lum-test",
  STRIPE_SECRET_KEY: "sk_test_fake",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_PRICE_LITE: PRICES.lite,
  STRIPE_PRICE_STARTER: PRICES.starter,
  STRIPE_PRICE_PLUS: PRICES.plus,
  STRIPE_PRICE_MAX: PRICES.max,
  STRIPE_PRICE_FAST20: PRICES.fast20,
  STRIPE_PRICE_FAST60: PRICES.fast60,
  STRIPE_PRICE_FAST129: PRICES.fast129,
  STRIPE_PRICE_FAST500: PRICES.fast500,
};
export const DL = { origin: "https://dl.new" };
export const PAGE_STATE = "page-state-0123456789abcdef";
/**
 * ENG-1097: WEB_PKCE_REQUIRED is on, so every web sign-in start must carry an S256 code_challenge
 * and the session POST its code_verifier (base64url(SHA-256(verifier)) === challenge). Tests use
 * this fixed pair (RFC 7636 shape: 43 base64url chars).
 */
export const TEST_PKCE_VERIFIER = "v".repeat(43);
export const TEST_PKCE_CHALLENGE = "7w_YNF9DSfIdPf_pRjSq646_kPr-2-o9NAl16JGghdM";
/** The query suffix a start sends so the required PKCE path is happy. */
export const TEST_PKCE_QUERY = `&code_challenge=${TEST_PKCE_CHALLENGE}&code_challenge_method=S256`;
/** What a session POST adds as its code_verifier. */
export const TEST_PKCE_BODY = { code_verifier: TEST_PKCE_VERIFIER };

export interface FakeSession {
  /** ENG-1135: the first invoice's PaymentIntent (set by pay()). */
  payment_intent?: string;
  id: string;
  mode: string;
  status: string;
  payment_status: string;
  metadata: Record<string, string>;
  price: string;
  customer: string | null;
  subscription: string | null;
  email: string | null;
  amount_total: number;
  created: number;
  form: URLSearchParams;
  /** The coupon Checkout applied (`discounts[0][coupon]`), or null. */
  coupon: string | null;
  /** ENG-745: the line item's seat quantity (default 1). */
  quantity: number;
}

export interface FakeSubscription {
  id: string;
  customer: string;
  status: string;
  price: string;
  item: string;
  /** ENG-745: the item's seat quantity (default 1). */
  quantity: number;
  current_period_end: number;
  cancel_at_period_end: boolean;
  /** Unix seconds a cancellation was set or the subscription ended (the backfill's window). */
  canceled_at?: number | null;
  ended_at?: number | null;
  cancel_at?: number | null;
  latest_invoice: string;
  metadata: Record<string, string>;
  /** Unix seconds the subscription was created. */
  created: number;
  /** Unix seconds while trialing, else null. */
  trial_end: number | null;
  /** Coupons on the subscription (the next invoice's discount). */
  discounts: string[];
}

/** An invoice the fake keeps, for the admin subscriptions read-out's lists. */
export interface FakeInvoice {
  id: string;
  customer: string | null;
  subscription: string | null;
  status: string;
  amount_paid: number;
  created: number;
  subtotal: number;
  total_discount_amounts: Array<{ amount: number }>;
  /** ENG-1135: the invoice's charge (the payment review reads the card from it). */
  charge?: string;
  /** ENG-1135: live-shape invoice (API version 2026-10-28.endive): no charge or payment_intent on the object. */
  liveShape?: boolean;
}

/** Immutable Stripe event payload, deliberately separate from current PaymentIntents. */
export interface FakeFailureEvent {
  id: string;
  object: "event";
  type: "payment_intent.payment_failed";
  created: number;
  data: { object: {
    id: string; object: "payment_intent"; customer: string | null; created: number;
    status: "requires_payment_method"; latest_charge: string | null;
    last_payment_error: { payment_method?: string | { id: string; object: "payment_method"; type: string; card?: { fingerprint?: string } } | null } | null;
  } };
}

export class FakeStripe {
  sessions = new Map<string, FakeSession>();
  subscriptions = new Map<string, FakeSubscription>();
  invoices = new Map<string, FakeInvoice>();
  /** Invoice id -> subscription id, for charges whose invoice isn't in `invoices`. */
  invoiceSubs = new Map<string, string>();
  /** ENG-1135: PaymentIntents by id (`pay()` sets each paid Checkout's first one). */
  paymentIntents = new Map<string, { id: string; object: string; customer: string | null; charge: string; invoice: string }>();
  /** ENG-1135: charge id -> invoice id, so the invoice lookup finds the charge (`pay()` fills it). */
  chargeInvoices = new Map<string, string>();
  charges = new Map<string, Record<string, unknown>>();
  /** ENG-1213: early fraud warnings the list endpoint returns (newest first as Stripe sorts). */
  efws: Array<Record<string, any>> = [];
  /** ENG-1256: explicit failure events, not a projection of current PI state. */
  disputes: Array<{ id: string; charge: string; created: number }> = [];
  failureEvents: FakeFailureEvent[] = [];
  paymentMethods = new Map<string, { id: string; object: "payment_method"; type: string; card?: { fingerprint?: string } }>();
  customers = new Map<string, Record<string, unknown>>();
  refunds: URLSearchParams[] = [];
  /** The customer id each billing portal session was opened for (ENG-753). */
  portalCustomers: string[] = [];
  /** Refunds as the list endpoint returns them (the POST forms stay in `refunds`). */
  refundRecords: Array<{ id: string; amount: number; created: number }> = [];
  /** Set to refuse Checkout's terms consent the way Stripe does without a terms URL in the public details. */
  refuseTermsConsent = false;
  /** Set to make the next subscription update fail as a declined card. */
  declineNext = false;
  /** Set to make the next price change return a $0 proration invoice (-X/+X on the new price), as older pending credits netting the charge do. */
  zeroUpgradeInvoice = false;
  /** Set to make the next subscription quantity update fail with a Stripe API error (500). */
  failNextUpdate = false;
  /** Set to make ending a trial now (the first real charge) fail as a declined card. */
  declineTrialEnd = false;
  /** Set to make ending a trial now fail as a Stripe error (not a decline). */
  failTrialEnd = false;
  /** ENG-1213: set to make the next subscription cancel (DELETE /v1/subscriptions/:id) fail once. */
  failNextCancel = false;
  /** Every subscription update's form, in order. */
  updates: Array<{ id: string; form: URLSearchParams }> = [];
  /** Coupons Stripe knows, with their percent off (duration once); others are refused at Checkout as Stripe does. */
  coupons = new Map<string, number>([["dlnew-bf-2026", 50]]);
  #n = 0;
  #declines = 0;
  /** ENG-1135: Checkout Sessions expired through POST /v1/checkout/sessions/:id/expire. */
  expired: string[] = [];

  /**
   * ENG-1135: a card attempt declined at an open Checkout Session, as Stripe does it for a
   * subscription-mode Checkout: the session gets a Stripe customer (the first attempt attaches it),
   * stays open, and the buyer's PaymentIntent fails with description "Subscription creation", no
   * metadata and (Stripe API 2025-03-31+) no invoice field. Returns the PaymentIntent to send as a
   * payment_intent.payment_failed event.
   */
  decline(sessionId: string, email?: string): Record<string, unknown> {
    const session = this.sessions.get(sessionId)!;
    if (!session.customer) session.customer = `cus_declined${String(++this.#declines).padStart(4, "0")}`;
    if (email) session.email = email;
    const id = `pi_declined${String(this.#declines).padStart(4, "0")}`;
    return { id, object: "payment_intent", amount: 0, currency: "usd", customer: session.customer, description: "Subscription creation", metadata: {}, status: "requires_payment_method", last_payment_error: { code: "card_declined", message: "Your card was declined." } };
  }

  constructor(private readonly service: Service) {
    service.setStripe((path, form, method) => this.handle(path, form, method));
  }

  get now(): number {
    return Math.floor(this.service.clock.now / 1000);
  }

  handle(path: string, form: URLSearchParams, method: string): Response {
    if (method === "POST" && path === "/v1/checkout/sessions") {
      if (this.refuseTermsConsent && form.get("consent_collection[terms_of_service]")) {
        return Response.json(
          { error: { type: "invalid_request_error", message: "You cannot collect consent to your terms of service unless a URL is set in the Stripe Dashboard. Update your public business details at https://dashboard.stripe.com/settings/public to add a terms of service URL." } },
          { status: 400 },
        );
      }
      const coupon = form.get("discounts[0][coupon]");
      if (coupon !== null && !this.coupons.has(coupon)) {
        return Response.json({ error: { type: "invalid_request_error", code: "resource_missing", param: "discounts[0][coupon]", message: `No such coupon: '${coupon}'` } }, { status: 400 });
      }
      if (coupon !== null && form.get("allow_promotion_codes") !== null) {
        return Response.json({ error: { type: "invalid_request_error", message: "You may only specify one of these parameters: allow_promotion_codes, discounts." } }, { status: 400 });
      }
      const id = `cs_test_${String(++this.#n).padStart(12, "a")}`;
      const metadata: Record<string, string> = {};
      for (const [key, value] of form) {
        const match = /^metadata\[(\w+)\]$/.exec(key);
        if (match) metadata[match[1]!] = value;
      }
      const quantity = Number(form.get("line_items[0][quantity]") ?? 1);
      this.sessions.set(id, { id, mode: form.get("mode")!, status: "open", payment_status: "unpaid", metadata, price: form.get("line_items[0][price]")!, customer: null, subscription: null, email: null, amount_total: 0, created: this.now, form, coupon, quantity: Number.isSafeInteger(quantity) && quantity >= 1 ? quantity : 1 });
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    }
    if (method === "GET" && path === "/v1/checkout/sessions") {
      // ENG-1135: list Checkout Sessions, newest first, filtered by customer and status (as Stripe does).
      const customer = form.get("customer");
      const status = form.get("status");
      let list = [...this.sessions.values()].sort((a, b) => b.created - a.created);
      if (customer) list = list.filter((session) => session.customer === customer);
      if (status) list = list.filter((session) => session.status === status);
      const limit = Number(form.get("limit") ?? 10);
      return Response.json({ object: "list", data: list.slice(0, limit).map((session) => this.sessionObject(session, false)), has_more: list.length > limit });
    }
    if (method === "GET" && path === "/v1/subscriptions") {
      const status = form.get("status");
      let subs = [...this.subscriptions.values()];
      if (status && status !== "all") subs = subs.filter((sub) => sub.status === status);
      const startingAfter = form.get("starting_after");
      if (startingAfter) {
        const index = subs.findIndex((sub) => sub.id === startingAfter);
        if (index >= 0) subs = subs.slice(index + 1);
      }
      const limit = Number(form.get("limit") ?? 100);
      return Response.json({ object: "list", data: subs.slice(0, limit).map((sub) => this.subscriptionObject(sub)), has_more: subs.length > limit });
    }
    if (method === "GET" && path === "/v1/invoices") {
      const status = form.get("status");
      const createdGte = Number(form.get("created[gte]") ?? Number.NaN);
      let invoices = [...this.invoices.values()];
      if (status && status !== "all") invoices = invoices.filter((invoice) => invoice.status === status);
      if (Number.isFinite(createdGte)) invoices = invoices.filter((invoice) => invoice.created >= createdGte);
      const startingAfter = form.get("starting_after");
      if (startingAfter) {
        const index = invoices.findIndex((invoice) => invoice.id === startingAfter);
        if (index >= 0) invoices = invoices.slice(index + 1);
      }
      const limit = Number(form.get("limit") ?? 100);
      return Response.json({ object: "list", data: invoices.slice(0, limit), has_more: invoices.length > limit });
    }
    if (method === "GET" && path === "/v1/refunds") {
      const createdGte = Number(form.get("created[gte]") ?? Number.NaN);
      let refunds = [...this.refundRecords];
      if (Number.isFinite(createdGte)) refunds = refunds.filter((refund) => refund.created >= createdGte);
      const startingAfter = form.get("starting_after");
      if (startingAfter) {
        const index = refunds.findIndex((refund) => refund.id === startingAfter);
        if (index >= 0) refunds = refunds.slice(index + 1);
      }
      const limit = Number(form.get("limit") ?? 100);
      return Response.json({ object: "list", data: refunds.slice(0, limit), has_more: refunds.length > limit });
    }
    let match = /^\/v1\/checkout\/sessions\/(.+)$/.exec(path);
    if (method === "GET" && match) {
      const session = this.sessions.get(match[1]!);
      if (!session) return Response.json({ error: { message: "No such checkout.session", code: "resource_missing" } }, { status: 404 });
      return Response.json(this.sessionObject(session, form.getAll("expand[0]").includes("subscription")));
    }
    match = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(path);
    if (method === "POST" && match) {
      // Stripe expires only an open Checkout Session; any other status is a 400.
      const session = this.sessions.get(match[1]!);
      if (!session) return Response.json({ error: { message: "No such checkout.session", code: "resource_missing" } }, { status: 404 });
      if (session.status !== "open") return Response.json({ error: { message: `You can only expire open sessions. Current status is ${session.status}.` } }, { status: 400 });
      session.status = "expired";
      this.expired.push(session.id);
      return Response.json(this.sessionObject(session, false));
    }
    match = /^\/v1\/coupons\/(.+)$/.exec(path);
    if (method === "GET" && match) {
      const percent = this.coupons.get(match[1]!);
      if (percent === undefined) return Response.json({ error: { message: `No such coupon: '${match[1]}'`, code: "resource_missing" } }, { status: 404 });
      return Response.json({ id: match[1], object: "coupon", percent_off: percent, duration: "once" });
    }
    match = /^\/v1\/subscriptions\/(.+)$/.exec(path);
    if (match) {
      const subscription = this.subscriptions.get(match[1]!);
      if (!subscription) return Response.json({ error: { message: "No such subscription" } }, { status: 404 });
      if (method === "POST") {
        if (this.declineNext && (form.get("items[0][price]") || form.get("items[0][quantity]"))) {
          this.declineNext = false;
          return Response.json({ error: { message: "Your card was declined.", code: "card_declined" } }, { status: 402 });
        }
        if (this.failNextUpdate && form.get("items[0][quantity]")) {
          this.failNextUpdate = false;
          return Response.json({ error: { type: "api_error", message: "An error occurred with our connection to Stripe." } }, { status: 500 });
        }
        this.updates.push({ id: subscription.id, form });
        if (form.get("trial_end") === "now") {
          if (this.declineTrialEnd) return Response.json({ error: { message: "Your card was declined.", code: "card_declined" } }, { status: 402 });
          if (this.failTrialEnd) return Response.json({ error: { type: "api_error", message: "An error occurred with our connection to Stripe." } }, { status: 500 });
          const coupon = form.get("discounts[0][coupon]");
          if (coupon !== null && !this.coupons.has(coupon)) return Response.json({ error: { message: `No such coupon: '${coupon}'`, code: "resource_missing" } }, { status: 400 });
          if (coupon) subscription.discounts = [coupon];
          subscription.status = "active";
          subscription.trial_end = null;
          subscription.current_period_end = this.now + 30 * 86_400;
          subscription.latest_invoice = `in_trial_end_${subscription.id}`;
          const subtotal = this.priceAmount(subscription.price);
          const percent = subscription.discounts.length > 0 ? (this.coupons.get(subscription.discounts[0]!) ?? 0) : 0;
          const amount = Math.round(subtotal * (1 - percent / 100));
          this.invoices.set(subscription.latest_invoice, {
            id: subscription.latest_invoice,
            customer: subscription.customer,
            subscription: subscription.id,
            status: "paid",
            amount_paid: amount,
            created: this.now,
            subtotal,
            total_discount_amounts: percent > 0 ? [{ amount: subtotal - amount }] : [],
          });
          return Response.json(this.subscriptionObject(subscription));
        }
        if (form.get("discounts[0][coupon]") !== null) {
          const coupon = form.get("discounts[0][coupon]")!;
          if (!this.coupons.has(coupon)) return Response.json({ error: { message: `No such coupon: '${coupon}'`, code: "resource_missing" } }, { status: 400 });
          subscription.discounts = [coupon];
          return Response.json(this.subscriptionObject(subscription));
        }
        for (const [key, value] of form) {
          const meta = /^metadata\[(\w+)\]$/.exec(key);
          if (meta) subscription.metadata[meta[1]!] = value;
        }
        if (form.get("items[0][price]")) {
          const previous = subscription.price;
          const next = form.get("items[0][price]")!;
          subscription.price = next;
          const oldCents = this.priceAmount(previous);
          const newCents = this.priceAmount(next);
          const zero = this.zeroUpgradeInvoice;
          this.zeroUpgradeInvoice = false;
          const paid = zero ? 0 : newCents - oldCents;
          const invoice = {
            id: "in_upgrade",
            object: "invoice",
            customer: subscription.customer,
            subscription: subscription.id,
            status: "paid",
            amount_paid: paid,
            subtotal: paid,
            total: paid,
            total_discount_amounts: [],
            created: this.now,
            parent: { subscription_details: { subscription: subscription.id, metadata: subscription.metadata } },
            lines: {
              data: zero
                ? [
                    { price: { id: next }, amount: -newCents, proration: true, period: { end: subscription.current_period_end } },
                    { price: { id: next }, amount: newCents, proration: true, period: { end: subscription.current_period_end } },
                  ]
                : [
                    { price: { id: previous }, amount: -oldCents, proration: true, period: { end: subscription.current_period_end } },
                    { price: { id: next }, amount: newCents, proration: true, period: { end: subscription.current_period_end } },
                  ],
            },
          };
          this.invoices.set(invoice.id, invoice as unknown as FakeInvoice);
          return Response.json({ ...this.subscriptionObject(subscription), latest_invoice: invoice });
        }
        if (form.get("items[0][quantity]")) {
          const quantity = Number(form.get("items[0][quantity]"));
          if (Number.isSafeInteger(quantity) && quantity >= 1) subscription.quantity = quantity;
        }
        return Response.json({ ...this.subscriptionObject(subscription), latest_invoice: { id: "in_seats", amount_paid: 0 } });
      }
      if (method === "DELETE") {
        if (this.failNextCancel) {
          this.failNextCancel = false;
          return Response.json({ error: { type: "api_error", message: "An error occurred with our connection to Stripe." } }, { status: 500 });
        }
        subscription.status = "canceled";
        return Response.json(this.subscriptionObject(subscription));
      }
      return Response.json(this.subscriptionObject(subscription));
    }
    match = /^\/v1\/customers\/(.+)$/.exec(path);
    if (method === "POST" && match) {
      const customer = this.customers.get(match[1]!) ?? {};
      for (const [key, value] of form) customer[key] = value;
      this.customers.set(match[1]!, customer);
      return Response.json({ id: match[1], ...customer });
    }
    if (method === "GET" && match) {
      const customer = this.customers.get(match[1]!);
      if (!customer) return Response.json({ error: { message: "No such customer", code: "resource_missing" } }, { status: 404 });
      return Response.json({ id: match[1], object: "customer", ...customer });
    }
    match = /^\/v1\/invoices\/(.+)$/.exec(path);
    if (method === "GET" && match) {
      const invoice = this.invoices.get(match[1]!);
      if (invoice) {
        const intent = [...this.paymentIntents.values()].find((pi) => pi.invoice === invoice.id);
        if (invoice.liveShape) {
          // endive: the invoice carries neither charge nor payment_intent; the payment is listed separately.
          const { charge: _charge, ...rest } = invoice as unknown as Record<string, unknown>;
          return Response.json({ ...rest, object: "invoice", status: "paid" });
        }
        return Response.json({ ...invoice, payment_intent: intent?.id ?? `pi_for_${match[1]}`, ...(intent ? { charge: intent.charge } : {}) });
      }
      // An invoice with no stored object (an id made up by a test's webhook, or a payment with no
      // charge) answers with its id, its invoiceSubs subscription and a payment intent, as before;
      // a deleted real invoice is simulated by the test via stripe.invoices/charges.
      const subscription = this.invoiceSubs.get(match[1]!);
      return Response.json({ id: match[1], ...(subscription ? { subscription } : {}), payment_intent: `pi_for_${match[1]}` });
    }
    if (method === "GET" && path === "/v1/invoice_payments") {
      // endive: an invoice's payments, each with its payment intent / charge. An invoice with no
      // payment intent at all (customer balance, no intent) lists no payment: the request 404s as
      // Stripe does for an unknown invoice.
      const invoiceId = form.get("invoice");
      const intent = [...this.paymentIntents.values()].find((pi) => pi.invoice === invoiceId);
      if (intent) return Response.json({ object: "list", data: [{ id: `inpay_${invoiceId}`, object: "invoice_payment", invoice: invoiceId, status: "paid", payment: { type: "payment_intent", payment_intent: intent.id, charge: intent.charge } }], has_more: false });
      // No payment intent (a customer balance payment): Stripe lists the balance payment, no charge.
      if (invoiceId && this.invoices.has(invoiceId)) return Response.json({ object: "list", data: [{ id: `inpay_${invoiceId}`, object: "invoice_payment", invoice: invoiceId, status: "paid", payment: { type: "customer_balance", payment_intent: null, charge: null } }], has_more: false });
      return Response.json({ object: "list", data: [], has_more: false });
    }
    if (method === "GET" && (path === "/v1/events" || path === "/v1/disputes")) {
      if ([...form.keys()].some((key) => key.startsWith("expand") || key === "customer")) throw new Error("fake Stripe: unsupported history filter/expansion");
      let rows: Array<FakeFailureEvent | { id: string; charge: string; created: number }> = path === "/v1/disputes" ? [...this.disputes] : this.failureEvents.filter((event) => event.type === form.get("type"));
      // ENG-1256: Stripe's dispute list accepts a `charge` filter (and paginates the filtered list).
      const chargeFilter = path === "/v1/disputes" ? form.get("charge") : null;
      if (chargeFilter) rows = rows.filter((row) => (row as { charge?: string }).charge === chargeFilter);
      rows = rows.sort((a, b) => b.created - a.created);
      const gte = Number(form.get("created[gte]") ?? Number.NaN);
      const lte = Number(form.get("created[lte]") ?? Number.NaN);
      if (Number.isFinite(gte)) rows = rows.filter((row) => row.created >= gte);
      if (Number.isFinite(lte)) rows = rows.filter((row) => row.created <= lte);
      const after = form.get("starting_after");
      if (after) {
        const cursor = rows.findIndex((row) => row.id === after);
        if (cursor < 0) return Response.json({ error: { type: "invalid_request_error", param: "starting_after", message: "No such cursor" } }, { status: 400 });
        rows = rows.slice(cursor + 1);
      }
      const limit = Number(form.get("limit") ?? 100);
      return Response.json({ object: "list", data: rows.slice(0, limit), has_more: rows.length > limit });
    }
    match = /^\/v1\/payment_methods\/([^/]+)$/.exec(path);
    if (method === "GET" && match) {
      const pm = this.paymentMethods.get(match[1]!);
      return pm ? Response.json(pm) : Response.json({ error: { code: "resource_missing", message: "No such payment_method" } }, { status: 404 });
    }
    match = /^\/v1\/payment_intents\/(.+)$/.exec(path);
    if (method === "GET" && match) {
      const intent = this.paymentIntents.get(match[1]!);
      if (!intent) return Response.json({ error: { message: "No such payment_intent", code: "resource_missing" } }, { status: 404 });
      const charge = this.charges.get(intent.charge);
      const expand = [...form.entries()].filter(([key]) => key.startsWith("expand[")).map(([, value]) => value);
      if (expand.some((value) => value !== "latest_charge")) throw new Error("fake Stripe: unsupported PaymentIntent expansion");
      return Response.json({ id: intent.id, object: "payment_intent", customer: intent.customer, created: this.invoices.get(intent.invoice)?.created ?? this.now, status: "succeeded", last_payment_error: null, latest_charge: expand.includes("latest_charge") ? charge ?? intent.charge : intent.charge });
    }
    match = /^\/v1\/charges\/(.+)$/.exec(path);
    if (method === "GET" && match) {
      const charge = this.charges.get(match[1]!);
      if (!charge) return Response.json({ error: { message: "No such charge", code: "resource_missing" } }, { status: 404 });
      return Response.json(charge);
    }
    if (method === "GET" && path === "/v1/radar/early_fraud_warnings") {
      // ENG-1213: list early fraud warnings, created[gte] filtered and paginated as Stripe does.
      const createdGte = Number(form.get("created[gte]") ?? Number.NaN);
      let efws = [...this.efws].sort((a, b) => Number(b.created ?? 0) - Number(a.created ?? 0));
      if (Number.isFinite(createdGte)) efws = efws.filter((efw) => Number(efw.created ?? 0) >= createdGte);
      // ENG-1256: Stripe's early fraud warning list accepts a `charge` filter.
      const chargeFilter = form.get("charge");
      if (chargeFilter) efws = efws.filter((efw) => efw.charge === chargeFilter);
      const startingAfter = form.get("starting_after");
      if (startingAfter) {
        const index = efws.findIndex((efw) => efw.id === startingAfter);
        if (index >= 0) efws = efws.slice(index + 1);
      }
      const limit = Number(form.get("limit") ?? 100);
      return Response.json({ object: "list", data: efws.slice(0, limit), has_more: efws.length > limit });
    }
    if (method === "POST" && path === "/v1/refunds") {
      // Stripe refuses to refund a payment that was refunded in full already.
      const payment = form.get("payment_intent") ?? form.get("charge");
      if (this.refunds.some((refund) => (refund.get("payment_intent") ?? refund.get("charge")) === payment)) {
        return Response.json({ error: { type: "invalid_request_error", code: "charge_already_refunded", message: "Charge has already been refunded." } }, { status: 400 });
      }
      this.refunds.push(form);
      const record = { id: `re_${this.refunds.length}`, amount: 700, created: this.now };
      this.refundRecords.push(record);
      return Response.json({ id: record.id, amount: record.amount });
    }
    if (method === "POST" && path === "/v1/billing_portal/sessions") {
      this.portalCustomers.push(String(form.get("customer") ?? ""));
      return Response.json({ id: "bps_1", url: "https://billing.stripe.com/p/session/test_1" });
    }
    throw new Error(`fake Stripe: unexpected ${method} ${path}`);
  }

  /** The invoice as expanded inside the subscription: a live-shape invoice carries no charge or payment_intent. */
  invoiceForExpand(invoiceId: string): unknown {
    const invoice = this.invoices.get(invoiceId);
    if (!invoice) return invoiceId;
    if (!invoice.liveShape) return invoice;
    const { charge: _charge, ...rest } = invoice as unknown as Record<string, unknown>;
    return { ...rest, object: "invoice", status: "paid" };
  }

  /** ENG-1135: a charge that passes the payment review: US card, matching billing country, CVC pass. */
  defaultCharge(id: string, customer: string | null): string {
    this.charges.set(id, {
      id,
      object: "charge",
      customer,
      billing_details: { address: { country: "US" } },
      payment_method_details: { type: "card", card: { brand: "visa", country: "US", checks: { cvc_check: "pass" } } },
    });
    return id;
  }

  /** Checkout completed and paid: a customer and an active subscription on the session's price. */
  pay(sessionId: string, email = "payer@example.com"): FakeSession {
    const session = this.sessions.get(sessionId)!;
    const n = this.sessions.size;
    session.status = "complete";
    session.payment_status = "paid";
    session.customer = `cus_${n}`;
    session.subscription = `sub_${n}`;
    session.email = email;
    session.amount_total = Math.round(this.subtotal(session) * (1 - (session.coupon ? this.coupons.get(session.coupon)! : 0) / 100));
    const invoiceId = `in_first_${n}`;
    // ENG-1135: the first invoice's PaymentIntent and charge (the payment review reads the card).
    const firstIntent = { id: `pi_for_${invoiceId}`, object: "payment_intent", customer: session.customer, charge: this.defaultCharge(`ch_first_${n}`, session.customer), invoice: invoiceId };
    session.payment_intent = firstIntent.id;
    this.paymentIntents.set(session.payment_intent, firstIntent);
    this.subscriptions.set(session.subscription, {
      id: session.subscription,
      customer: session.customer,
      status: "active",
      price: session.price,
      item: `si_${n}`,
      quantity: session.quantity,
      current_period_end: this.now + 30 * 86_400,
      cancel_at_period_end: false,
      latest_invoice: invoiceId,
      metadata: { ...session.metadata },
      created: this.now,
      trial_end: null,
      discounts: session.coupon ? [session.coupon] : [],
    });
    this.invoices.set(invoiceId, {
      id: invoiceId,
      customer: session.customer,
      subscription: session.subscription,
      status: "paid",
      amount_paid: session.amount_total,
      created: this.now,
      subtotal: this.subtotal(session),
      total_discount_amounts: session.coupon ? [{ amount: this.subtotal(session) - session.amount_total }] : [],
      // ENG-1135: the invoice's charge (the payment review reads the card from it).
      charge: firstIntent.charge,
    });
    return session;
  }

  /** A card trial's Checkout completed: the card saved, $0 now, the subscription trialing for its trial_period_days. */
  startTrial(sessionId: string, email = "payer@example.com"): FakeSession {
    const session = this.sessions.get(sessionId)!;
    const days = Number(session.form.get("subscription_data[trial_period_days]"));
    assert.ok(days > 0, "not a trial Checkout");
    const n = this.sessions.size;
    session.status = "complete";
    session.payment_status = "no_payment_required";
    session.customer = `cus_${n}`;
    session.subscription = `sub_${n}`;
    session.email = email;
    session.amount_total = 0;
    const invoiceId = `in_trial_${n}`;
    this.subscriptions.set(session.subscription, {
      id: session.subscription,
      customer: session.customer,
      status: "trialing",
      price: session.price,
      item: `si_${n}`,
      quantity: session.quantity,
      current_period_end: this.now + days * 86_400,
      cancel_at_period_end: false,
      latest_invoice: invoiceId,
      metadata: { ...this.subscriptionMetadata(session.form) },
      created: this.now,
      trial_end: this.now + days * 86_400,
      discounts: [],
    });
    this.invoices.set(invoiceId, {
      id: invoiceId,
      customer: session.customer,
      subscription: session.subscription,
      status: "paid",
      amount_paid: 0,
      created: this.now,
      subtotal: 0,
      total_discount_amounts: [],
    });
    return session;
  }

  subscriptionMetadata(form: URLSearchParams): Record<string, string> {
    const metadata: Record<string, string> = {};
    for (const [key, value] of form) {
      const match = /^subscription_data\[metadata\]\[(\w+)\]$/.exec(key);
      if (match) metadata[match[1]!] = value;
    }
    return metadata;
  }

  /** The session's price before any discount, in cents (per-seat price times the quantity). */
  subtotal(session: FakeSession): number {
    const unit = session.price === PRICES.lite ? 300 : session.price === PRICES.plus ? 2000 : session.price === PRICES.max ? 6000 : 700;
    return unit * (session.quantity ?? 1);
  }

  sessionObject(session: FakeSession, expand: boolean): Record<string, unknown> {
    const subscription = session.subscription ? this.subscriptions.get(session.subscription) : undefined;
    const paid = session.status === "complete" && session.payment_status === "paid";
    const discount = paid ? this.subtotal(session) - session.amount_total : 0;
    return {
      amount_subtotal: paid ? this.subtotal(session) : 0,
      total_details: { amount_discount: discount, amount_shipping: 0, amount_tax: 0 },
      discounts: session.coupon ? [{ coupon: session.coupon, promotion_code: null }] : [],
      id: session.id,
      object: "checkout.session",
      mode: session.mode,
      status: session.status,
      payment_status: session.payment_status,
      metadata: session.metadata,
      customer: session.customer,
      subscription: expand && subscription ? this.subscriptionObject(subscription) : session.subscription,
      payment_intent: session.payment_intent ?? null,
      customer_details: session.email ? { email: session.email } : null,
      amount_total: session.amount_total,
      created: session.created,
      // Checkout can't complete without the checkbox when it was required.
      consent: session.status === "complete" && session.form.get("consent_collection[terms_of_service]") === "required" ? { terms_of_service: "accepted", promotions: null } : null,
    };
  }

  /** A Price's amount in cents, from its id. */
  priceAmount(priceId: string): number {
    return priceId === PRICES.lite ? 300 : priceId === PRICES.plus ? 2000 : priceId === PRICES.max ? 6000 : priceId === PRICES.fast20 ? 2000 : priceId === PRICES.fast60 ? 6000 : priceId === PRICES.fast129 ? 12900 : priceId === PRICES.fast500 ? 50000 : 700;
  }

  priceObject(priceId: string): Record<string, unknown> {
    return { id: priceId, object: "price", unit_amount: this.priceAmount(priceId), recurring: { interval: "month" }, nickname: null, lookup_key: null };
  }

  subscriptionObject(subscription: FakeSubscription): Record<string, unknown> {
    return {
      id: subscription.id,
      object: "subscription",
      customer: subscription.customer,
      status: subscription.status,
      cancel_at_period_end: subscription.cancel_at_period_end,
      canceled_at: subscription.canceled_at ?? null,
      ended_at: subscription.ended_at ?? null,
      cancel_at: subscription.cancel_at ?? null,
      latest_invoice: this.invoiceForExpand(subscription.latest_invoice),
      metadata: subscription.metadata,
      created: subscription.created,
      current_period_end: subscription.current_period_end,
      trial_end: subscription.trial_end,
      discounts: subscription.discounts,
      items: { data: [{ id: subscription.item, quantity: subscription.quantity, price: this.priceObject(subscription.price), current_period_end: subscription.current_period_end }] },
    };
  }
}

/** POSTs a signed Stripe event to the webhook (`created`: override the event time, in Unix seconds). */
export async function webhook(service: Service, type: string, object: Record<string, unknown>, id = `evt_${type}_${Math.random().toString(36).slice(2)}`, created = Math.floor(service.clock.now / 1000)): Promise<{ status: number; body: Record<string, unknown> }> {
  const { signatureHeader } = await import("../src/stripe.js");
  const body = JSON.stringify({ id, object: "event", type, created, data: { object } });
  const header = await signatureHeader(WEBHOOK_SECRET, created, body);
  const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": header } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

let buyIp = 0;
/** A fresh visitor network for a test Checkout: the ENG-1135 per-network Checkout-session cap
 * (2 an hour) is not what these flows exercise; one test opening several Checkouts is not one viewer. */
export function freshCheckoutIp(): string {
  buyIp += 1;
  return `198.18.${Math.floor(buyIp / 250) % 250}.${buyIp % 250}`;
}
/** Starts Checkout for a plan from dl.new and pays it. */
export async function buy(service: Service, stripe: FakeStripe, plan: "lite" | "starter" | "plus" | "max" = "starter", email = "payer@example.com", quantity?: number, extra: Record<string, unknown> = {}): Promise<FakeSession> {
  const response = await service.request("POST", "/web/checkout/plan", { body: { plan, ...(quantity !== undefined ? { quantity } : {}), ...extra }, headers: DL, ip: freshCheckoutIp() });
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId } = (await response.json()) as { sessionId: string };
  return stripe.pay(sessionId, email);
}

/** The 6-digit code in the last email sent to `to`. */
export function lastCode(service: Service, to: string): string {
  const message = [...service.calls.userEmail].reverse().find((entry) => entry.to === to);
  assert.ok(message, `no email to ${to}`);
  const match = /\b(\d{6})\b/.exec(String(message.text));
  assert.ok(match, String(message.text));
  return match[1]!;
}

export interface SessionResponse {
  token: string;
  expiresIn: number;
  created: boolean;
  claimed: { plan: string; sessionId: string } | null;
  account: Record<string, any>;
}

/** Email sign-up or sign-in end to end: the code, then the session response. */
export async function emailSignIn(service: Service, email: string, sessionId?: string): Promise<SessionResponse> {
  const start = await service.request("POST", "/web/auth/email/start", { body: { email, ...(sessionId ? { sessionId } : {}) }, headers: DL });
  assert.equal(start.status, 200, await start.clone().text());
  const verify = await service.request("POST", "/web/auth/email/verify", { body: { email, code: lastCode(service, email), ...(sessionId ? { sessionId } : {}) }, headers: DL });
  assert.equal(verify.status, 200, await verify.clone().text());
  return (await verify.json()) as SessionResponse;
}

/**
 * dl.new's GitHub sign-in up to the page's one-time code (or the error fragment). `ref` is the
 * invite code the page carried (a dl.new/r/<code> link's dl_ref cookie, ENG-111); `ip` sets the
 * network the round trip comes from (referral anti-abuse).
 */
export async function githubRoundTrip(
  service: Service,
  user: GitHubUserFixture,
  returnTo = "https://dl.new/account",
  options: { ref?: string; ip?: string } = {},
): Promise<string> {
  const ip = options.ip === undefined ? {} : { ip: options.ip };
  const ref = options.ref ? `&ref=${encodeURIComponent(options.ref)}` : "";
  const start = await service.request("GET", `/web/auth/github?return=${encodeURIComponent(returnTo)}&state=${PAGE_STATE}${ref}${TEST_PKCE_QUERY}`, ip);
  assert.equal(start.status, 302, await start.clone().text());
  const location = new URL(start.headers.get("location")!);
  assert.equal(location.origin, "https://github.com");
  assert.equal(location.searchParams.get("scope"), "user:email");
  const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const callback = await service.request("GET", `/device/callback?code=${encodeURIComponent(JSON.stringify(user))}&state=${location.searchParams.get("state")}`, { headers: { cookie }, ...ip });
  assert.equal(callback.status, 303);
  const back = callback.headers.get("location")!;
  assert.ok(back.startsWith(`${returnTo}#`), back);
  return back.slice(returnTo.length + 1);
}
