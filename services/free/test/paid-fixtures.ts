import assert from "node:assert/strict";
import type { Service } from "./harness.js";

/**
 * dl.new's paid launch in tests: a small stateful Stripe (Checkout Sessions, subscriptions,
 * customers, invoices, refunds, the portal) behind the harness's fetch, and helpers that walk a
 * person through pay → account. Nothing leaves the process.
 */

export const WEBHOOK_SECRET = "whsec_test_paid_0123456789";
export const PRICES = {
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
  STRIPE_PRICE_STARTER: PRICES.starter,
  STRIPE_PRICE_PLUS: PRICES.plus,
  STRIPE_PRICE_MAX: PRICES.max,
  STRIPE_PRICE_FAST20: PRICES.fast20,
  STRIPE_PRICE_FAST60: PRICES.fast60,
  STRIPE_PRICE_FAST129: PRICES.fast129,
  STRIPE_PRICE_FAST500: PRICES.fast500,
};
/** The team tiers' Prices (ENG-189 slice 4), per seat per month. */
export const TEAM_PRICES = {
  team: "price_team123",
  team_plus: "price_teamplus123",
  team_max: "price_teammax123",
} as const;
export const TEAM_VARS = {
  STRIPE_PRICE_TEAM: TEAM_PRICES.team,
  STRIPE_PRICE_TEAM_PLUS: TEAM_PRICES.team_plus,
  STRIPE_PRICE_TEAM_MAX: TEAM_PRICES.team_max,
};
export const DL = { origin: "https://dl.new" };
export const PAGE_STATE = "page-state-0123456789abcdef";

export interface FakeSession {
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
  /** The line item's quantity (a team Checkout's seats; 1 otherwise). */
  quantity: number;
}

export interface FakeSubscription {
  id: string;
  customer: string;
  status: string;
  price: string;
  item: string;
  current_period_end: number;
  cancel_at_period_end: boolean;
  latest_invoice: string;
  metadata: Record<string, string>;
  /** Unix seconds the subscription was created. */
  created: number;
  /** Unix seconds while trialing, else null. */
  trial_end: number | null;
  /** Coupons on the subscription (the next invoice's discount). */
  discounts: string[];
  /** The subscription item's quantity (a team's seats; 1 otherwise). */
  quantity: number;
  /** The subscription schedule that manages this subscription, if any. */
  schedule?: string;
}

/** A subscription schedule the fake keeps (a team tier downgrade, ENG-189 slice 4). */
export interface FakeSchedule {
  id: string;
  status: string;
  subscription: string;
  phases: Array<{ items: Array<{ price: string; quantity: number }>; start_date?: number; end_date?: number }>;
  end_behavior: string;
  released: boolean;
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
}

export class FakeStripe {
  sessions = new Map<string, FakeSession>();
  subscriptions = new Map<string, FakeSubscription>();
  invoices = new Map<string, FakeInvoice>();
  customers = new Map<string, Record<string, string>>();
  refunds: URLSearchParams[] = [];
  /** Refunds as the list endpoint returns them (the POST forms stay in `refunds`). */
  refundRecords: Array<{ id: string; amount: number; created: number }> = [];
  /** Set to refuse Checkout's terms consent the way Stripe does without a terms URL in the public details. */
  refuseTermsConsent = false;
  /** Set to make the next subscription update fail as a declined card. */
  declineNext = false;
  /** Set to make ending a trial now (the first real charge) fail as a declined card. */
  declineTrialEnd = false;
  /** Set to make ending a trial now fail as a Stripe error (not a decline). */
  failTrialEnd = false;
  /** Every subscription update's form, in order. */
  updates: Array<{ id: string; form: URLSearchParams }> = [];
  /** Subscription schedules by id (a team tier downgrade). */
  schedules = new Map<string, FakeSchedule>();
  /** Every subscription-schedule write's form, in order (the create, the phases, a release). */
  scheduleCalls: Array<{ id: string; form: URLSearchParams }> = [];
  /** Set to make creating a subscription schedule fail as a Stripe error (a 500). */
  failSchedule = false;
  /** Set to make releasing a subscription schedule fail as a Stripe error (a 500). */
  failScheduleRelease = false;
  /** Coupons Stripe knows, with their percent off (duration once); others are refused at Checkout as Stripe does. */
  coupons = new Map<string, number>([["dlnew-bf-2026", 50]]);
  #n = 0;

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
      this.sessions.set(id, { id, mode: form.get("mode")!, status: "open", payment_status: "unpaid", metadata, price: form.get("line_items[0][price]")!, customer: null, subscription: null, email: null, amount_total: 0, created: this.now, form, coupon, quantity: Number.isSafeInteger(quantity) && quantity > 0 ? quantity : 1 });
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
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
        // Stripe refuses to change a subscription a schedule manages: the schedule owns its items.
        if (subscription.schedule) {
          return Response.json({ error: { message: "This subscription is managed by a subscription schedule. Use the subscription schedule to update it." } }, { status: 400 });
        }
        if (this.declineNext && form.get("items[0][price]")) {
          this.declineNext = false;
          return Response.json({ error: { message: "Your card was declined.", code: "card_declined" } }, { status: 402 });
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
        if (form.get("items[0][price]")) subscription.price = form.get("items[0][price]")!;
        if (form.get("items[0][quantity]")) subscription.quantity = Number(form.get("items[0][quantity]"));
        if (form.get("cancel_at_period_end") !== null) subscription.cancel_at_period_end = form.get("cancel_at_period_end") === "true";
        return Response.json({ ...this.subscriptionObject(subscription), latest_invoice: { id: "in_upgrade", amount_paid: 1300 } });
      }
      if (method === "DELETE") {
        subscription.status = "canceled";
        return Response.json(this.subscriptionObject(subscription));
      }
      return Response.json(this.subscriptionObject(subscription));
    }
    if (method === "POST" && path === "/v1/subscription_schedules") {
      if (this.failSchedule) return Response.json({ error: { type: "api_error", message: "An error occurred with our connection to Stripe." } }, { status: 500 });
      const subscription = this.subscriptions.get(form.get("from_subscription") ?? "");
      if (!subscription) return Response.json({ error: { message: "No such subscription" } }, { status: 404 });
      if (subscription.schedule) {
        return Response.json({ error: { message: "This subscription is already managed by a subscription schedule. Release the existing schedule before creating a new one." } }, { status: 400 });
      }
      const id = `sub_sched_${String(++this.#n).padStart(12, "a")}`;
      const schedule: FakeSchedule = {
        id,
        status: "not_started",
        subscription: subscription.id,
        phases: [{ items: [{ price: subscription.price, quantity: subscription.quantity }], start_date: subscription.created, end_date: subscription.current_period_end }],
        end_behavior: "release",
        released: false,
      };
      this.schedules.set(id, schedule);
      subscription.schedule = id;
      this.scheduleCalls.push({ id, form });
      return Response.json(this.scheduleObject(schedule));
    }
    match = /^\/v1\/subscription_schedules\/(.+)\/release$/.exec(path);
    if (method === "POST" && match) {
      if (this.failScheduleRelease) return Response.json({ error: { type: "api_error", message: "An error occurred with our connection to Stripe." } }, { status: 500 });
      const schedule = this.schedules.get(match[1]!);
      if (!schedule) return Response.json({ error: { message: "No such subscription schedule" } }, { status: 404 });
      schedule.released = true;
      schedule.status = "released";
      const managed = this.subscriptions.get(schedule.subscription);
      if (managed) managed.schedule = undefined;
      this.scheduleCalls.push({ id: schedule.id, form });
      return Response.json(this.scheduleObject(schedule));
    }
    match = /^\/v1\/subscription_schedules\/(.+)$/.exec(path);
    if (method === "POST" && match) {
      const schedule = this.schedules.get(match[1]!);
      if (!schedule) return Response.json({ error: { message: "No such subscription schedule" } }, { status: 404 });
      this.scheduleCalls.push({ id: schedule.id, form });
      schedule.end_behavior = form.get("end_behavior") ?? schedule.end_behavior;
      const phases: FakeSchedule["phases"] = [];
      for (let index = 0; form.get(`phases[${index}][items][0][price]`) !== null; index++) {
        const price = form.get(`phases[${index}][items][0][price]`)!;
        const quantity = Number(form.get(`phases[${index}][items][0][quantity]`) ?? 1);
        const end = form.get(`phases[${index}][end_date]`);
        phases.push({ items: [{ price, quantity }], ...(end === null ? {} : { end_date: Number(end) }) });
      }
      schedule.phases = phases;
      schedule.status = "active";
      return Response.json(this.scheduleObject(schedule));
    }
    match = /^\/v1\/customers\/(.+)$/.exec(path);
    if (method === "POST" && match) {
      const customer = this.customers.get(match[1]!) ?? {};
      for (const [key, value] of form) customer[key] = value;
      this.customers.set(match[1]!, customer);
      return Response.json({ id: match[1], ...customer });
    }
    match = /^\/v1\/invoices\/(.+)$/.exec(path);
    if (method === "GET" && match) {
      const invoice = this.invoices.get(match[1]!);
      return Response.json(invoice ? { ...invoice, payment_intent: `pi_for_${match[1]}` } : { id: match[1], payment_intent: `pi_for_${match[1]}` });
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
    if (method === "POST" && path === "/v1/billing_portal/sessions") return Response.json({ id: "bps_1", url: "https://billing.stripe.com/p/session/test_1" });
    throw new Error(`fake Stripe: unexpected ${method} ${path}`);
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
    session.amount_total = Math.round(this.subtotal(session) * session.quantity * (1 - (session.coupon ? this.coupons.get(session.coupon)! : 0) / 100));
    const invoiceId = `in_first_${n}`;
    this.subscriptions.set(session.subscription, {
      id: session.subscription,
      customer: session.customer,
      status: "active",
      price: session.price,
      item: `si_${n}`,
      current_period_end: this.now + 30 * 86_400,
      cancel_at_period_end: false,
      latest_invoice: invoiceId,
      metadata: { ...session.metadata },
      created: this.now,
      trial_end: null,
      discounts: session.coupon ? [session.coupon] : [],
      quantity: session.quantity,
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
      current_period_end: this.now + days * 86_400,
      cancel_at_period_end: false,
      latest_invoice: invoiceId,
      metadata: { ...this.subscriptionMetadata(session.form) },
      created: this.now,
      trial_end: this.now + days * 86_400,
      discounts: [],
      quantity: 1,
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

  /** The session's price before any discount, in cents. */
  subtotal(session: FakeSession): number {
    return this.priceAmount(session.price);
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
      customer_details: session.email ? { email: session.email } : null,
      amount_total: session.amount_total,
      created: session.created,
      // Checkout can't complete without the checkbox when it was required.
      consent: session.status === "complete" && session.form.get("consent_collection[terms_of_service]") === "required" ? { terms_of_service: "accepted", promotions: null } : null,
    };
  }

  /** A Price's amount in cents, from its id. */
  priceAmount(priceId: string): number {
    return priceId === PRICES.plus
      ? 2000
      : priceId === PRICES.max
        ? 6000
        : priceId === PRICES.fast20
          ? 2000
          : priceId === PRICES.fast60
            ? 6000
            : priceId === PRICES.fast129
              ? 12900
              : priceId === PRICES.fast500
                ? 50000
                : priceId === TEAM_PRICES.team
                  ? 10000
                  : priceId === TEAM_PRICES.team_plus
                    ? 25000
                    : priceId === TEAM_PRICES.team_max
                      ? 50000
                      : 700;
  }

  priceObject(priceId: string): Record<string, unknown> {
    return { id: priceId, object: "price", unit_amount: this.priceAmount(priceId), recurring: { interval: "month" }, nickname: null, lookup_key: null };
  }

  scheduleObject(schedule: FakeSchedule): Record<string, unknown> {
    return {
      id: schedule.id,
      object: "subscription_schedule",
      status: schedule.status,
      subscription: schedule.subscription,
      end_behavior: schedule.end_behavior,
      released: schedule.released,
      phases: schedule.phases.map((phase) => ({
        items: phase.items.map((item) => ({ price: this.priceObject(item.price), quantity: item.quantity })),
        ...(phase.start_date === undefined ? {} : { start_date: phase.start_date }),
        ...(phase.end_date === undefined ? {} : { end_date: phase.end_date }),
      })),
    };
  }

  subscriptionObject(subscription: FakeSubscription): Record<string, unknown> {
    return {
      id: subscription.id,
      object: "subscription",
      customer: subscription.customer,
      status: subscription.status,
      cancel_at_period_end: subscription.cancel_at_period_end,
      latest_invoice: subscription.latest_invoice,
      metadata: subscription.metadata,
      created: subscription.created,
      current_period_end: subscription.current_period_end,
      trial_end: subscription.trial_end,
      discounts: subscription.discounts,
      schedule: subscription.schedule ? { id: subscription.schedule } : null,
      items: { data: [{ id: subscription.item, quantity: subscription.quantity, price: this.priceObject(subscription.price), current_period_end: subscription.current_period_end }] },
    };
  }
}

/** POSTs a signed Stripe event to the webhook. */
export async function webhook(service: Service, type: string, object: Record<string, unknown>, id = `evt_${type}_${Math.random().toString(36).slice(2)}`): Promise<{ status: number; body: Record<string, unknown> }> {
  const { signatureHeader } = await import("../src/stripe.js");
  const created = Math.floor(service.clock.now / 1000);
  const body = JSON.stringify({ id, object: "event", type, created, data: { object } });
  const header = await signatureHeader(WEBHOOK_SECRET, created, body);
  const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": header } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Starts Checkout for a plan from dl.new and pays it. */
export async function buy(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "starter", email = "payer@example.com"): Promise<FakeSession> {
  const response = await service.request("POST", "/web/checkout/plan", { body: { plan }, headers: DL });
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
  user: { id: number; login: string; email?: string | null; createdAt?: string; publicRepos?: number; contributions?: number },
  returnTo = "https://dl.new/account",
  options: { ref?: string; ip?: string } = {},
): Promise<string> {
  const ip = options.ip === undefined ? {} : { ip: options.ip };
  const ref = options.ref ? `&ref=${encodeURIComponent(options.ref)}` : "";
  const start = await service.request("GET", `/web/auth/github?return=${encodeURIComponent(returnTo)}&state=${PAGE_STATE}${ref}`, ip);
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
