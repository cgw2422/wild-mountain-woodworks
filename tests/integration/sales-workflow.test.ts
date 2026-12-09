import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcceptedSnapshot, RevisionInput, RevisionLineInput } from "@/lib/sales/quotes";
import type { OrderUpdateInput } from "@/lib/sales/orders";

vi.mock("next/headers", async () => (await import("../support/next-request")).nextHeaders);
vi.mock("next/navigation", async () => (await import("../support/next-request")).nextNavigation);
vi.mock("next/cache", async () => (await import("../support/next-request")).nextCache);

const { prisma } = await import("@/lib/db");
const { resetRequest } = await import("../support/next-request");
const { createConfigurationQuote, createGeneralQuote } = await import("@/lib/services/submissions");
const quotes = await import("@/lib/sales/quotes");
const invoices = await import("@/lib/sales/invoices");
const payments = await import("@/lib/sales/payments");
const orders = await import("@/lib/sales/orders");
const { loadCustomerQuote, customerInvoiceView, customerOrderView } = await import("@/lib/sales/views");
const { setInvoicingProviderForTests } = await import("@/lib/sales/stripe");
const { SalesError } = await import("@/lib/sales/errors");
const { hasTestDb, resetDb, seedRidge } = await import("../support/db");
const { fakeStripe } = await import("../support/fake-stripe");

const customer = { name: "Jamie Rivers", email: "Jamie@Example.com", phone: null, zipCode: "43215", timeline: null, notes: "Please call after 5." };
const meta = { ip: "198.51.100.7", userAgent: "Mozilla/5.0 test" };
let actor: { id: string; name: string };

async function requestQuote(quantity = 1) {
  const { product, ids } = await seedRidge();
  const quote = await createConfigurationQuote({
    ...customer,
    quantity,
    address: "12 Oak St, Columbus OH",
    productId: product.id,
    selection: { options: { [ids.size]: ids.s84, [ids.wood]: ids.walnut }, addOns: { [ids.bench]: 1 }, customDetails: {} },
  });
  return { quote, product, ids };
}

/** Save the current draft with simple lines: one piece + delivery, 50% deposit. */
async function priceDraft(quoteId: string, lines?: RevisionLineInput[], deposit: Partial<RevisionInput> = {}) {
  const q = await prisma.quoteRequest.findUniqueOrThrow({ where: { id: quoteId }, include: { currentRevision: { include: { lineItems: { orderBy: { position: "asc" } } } } } });
  const rev = q.currentRevision!;
  return quotes.saveRevision(actor, quoteId, {
    customerName: rev.customerName,
    customerEmail: rev.customerEmail,
    customerPhone: rev.customerPhone,
    customerAddress: rev.customerAddress,
    customerNotes: "Built to order in our shop.",
    terms: "Deposit due to begin.",
    expiresAt: null,
    leadTime: "8–10 weeks",
    estimatedCompletion: "Early March",
    deliveryDetails: "White-glove delivery",
    depositType: "PERCENTAGE",
    depositPercentBps: 5000,
    depositAmountCents: null,
    taxCents: 0,
    lines:
      lines ??
      [
        ...rev.lineItems.map((l) => ({ sourceId: l.id, kind: l.kind, description: l.description, notes: l.notes, quantity: l.quantity, unitPriceCents: l.unitPriceCents, taxable: l.taxable, productId: l.productId })),
        { sourceId: null, kind: "DELIVERY" as const, description: "Delivery & setup", notes: null, quantity: 1, unitPriceCents: 15000, taxable: false, productId: null },
      ],
    ...deposit,
  });
}

describe.skipIf(!hasTestDb)("sales workflow: quote → order → invoice → payment", () => {
  beforeEach(async () => {
    await resetDb();
    resetRequest();
    await prisma.siteSetting.create({ data: { id: "default", defaultQuoteTerms: "Standard terms." } });
    const a = await prisma.adminUser.create({ data: { email: "owner@example.com", name: "Owner", role: "OWNER" } });
    actor = { id: a.id, name: a.name };
    setInvoicingProviderForTests(null);
  });
  afterEach(() => {
    setInvoicingProviderForTests(null);
    vi.unstubAllEnvs();
  });

  it("stores a request as a numbered quote with a customer, token and prefilled draft revision", async () => {
    const { quote } = await requestQuote(2);
    expect(quote).toMatchObject({ number: "WMWQ-2001", status: "NEW", quantity: 2, address: "12 Oak St, Columbus OH" });
    expect(quote.customerToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const c = await prisma.customer.findFirstOrThrow();
    expect(c).toMatchObject({ email: "jamie@example.com", name: "Jamie Rivers", deliveryAddress: "12 Oak St, Columbus OH" });
    const rev = await prisma.quoteRevision.findFirstOrThrow({ where: { quoteId: quote.id }, include: { lineItems: { orderBy: { position: "asc" } } } });
    expect(rev).toMatchObject({ number: 1, status: "DRAFT", terms: "Standard terms.", depositType: "PERCENTAGE", depositPercentBps: 5000 });
    // Piece at its base price, each priced option on its own line (300 + 600), bench add-on 350 — all × 2.
    expect(rev.lineItems.map((l) => [l.kind, l.quantity, l.unitPriceCents])).toEqual([
      ["PRODUCT", 2, 120000],
      ["ADDON", 2, 30000],
      ["ADDON", 2, 60000],
      ["ADDON", 2, 35000],
    ]);
    expect(rev.totalCents).toBe(490000);
    expect(quote.estimatedTotalCents).toBe(490000);
    // Emails are logged (customer confirmation + admin notification only if an admin address exists).
    expect(await prisma.emailLog.count({ where: { template: "quote_request_received" } })).toBe(1);
    expect(await prisma.customerActivity.count({ where: { type: "quote.requested" } })).toBe(1);
    // A second request from the same email reuses the customer (exact match only).
    await createGeneralQuote({ ...customer, email: "jamie@example.com", interest: "Bench", requestedDimensions: null });
    await createGeneralQuote({ ...customer, email: "jamie.rivers@example.com", interest: "Desk", requestedDimensions: null });
    expect(await prisma.customer.count()).toBe(2);
    expect((await prisma.quoteRequest.findMany({ orderBy: { createdAt: "asc" } })).map((q) => q.number)).toEqual(["WMWQ-2001", "WMWQ-2002", "WMWQ-2003"]);
  });

  it("edits the draft with server-computed totals and audited price changes; never trusts browser product ids", async () => {
    const { quote } = await requestQuote();
    const q = await prisma.quoteRequest.findUniqueOrThrow({ where: { id: quote.id }, include: { currentRevision: { include: { lineItems: true } } } });
    const product = q.currentRevision!.lineItems.find((l) => l.kind === "PRODUCT")!;
    const totals = await priceDraft(quote.id, [
      { sourceId: product.id, kind: "PRODUCT", description: product.description, notes: null, quantity: 1, unitPriceCents: 200000, taxable: true, productId: product.productId },
      { sourceId: null, kind: "DISCOUNT", description: "Returning customer", notes: null, quantity: 1, unitPriceCents: 10000, taxable: true, productId: null },
      { sourceId: null, kind: "DELIVERY", description: "Delivery", notes: null, quantity: 1, unitPriceCents: 15000, taxable: false, productId: null },
      { sourceId: null, kind: "INSTALLATION", description: "Wall mounting", notes: null, quantity: 1, unitPriceCents: 5000, taxable: false, productId: null },
      { sourceId: null, kind: "CUSTOM", description: "Fake product", notes: null, quantity: 1, unitPriceCents: 1000, taxable: true, productId: "not-a-real-product" },
    ]);
    expect(totals).toMatchObject({ subtotalCents: 201000, discountCents: 10000, deliveryCents: 15000, otherChargesCents: 5000, totalCents: 211000, depositCents: 105500, balanceCents: 105500 });
    const lines = await prisma.quoteLineItem.findMany({ where: { revisionId: q.currentRevisionId! }, orderBy: { position: "asc" } });
    expect(lines[0]!.configuration).not.toBeNull(); // snapshot carried from the source line
    expect(lines[1]!.unitPriceCents).toBe(-10000); // discounts always negative
    expect(lines[4]!.productId).toBeNull(); // unknown product id dropped
    const audit = await prisma.activityLog.findFirstOrThrow({ where: { type: "quote.pricing_changed" } });
    expect(audit.message).toMatch(/1 × \$1,200 → 1 × \$2,000/);
    expect((await prisma.quoteRequest.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe("DRAFT");
    // Fixed deposits are capped at the total; NONE is zero.
    expect(await priceDraft(quote.id, undefined, { depositType: "FIXED_AMOUNT", depositAmountCents: 99_999_999 })).toMatchObject({ depositCents: expect.any(Number), balanceCents: 0 });
    expect(await priceDraft(quote.id, undefined, { depositType: "NONE" })).toMatchObject({ depositCents: 0 });
  });

  it("sends, supersedes revisions and only accepts the current one", async () => {
    const { quote } = await requestQuote();
    await priceDraft(quote.id);
    const sent = await quotes.sendQuote(actor, quote.id);
    expect(sent.status).toBe("SENT");
    const log = await prisma.emailLog.findFirstOrThrow({ where: { template: "quote_sent" } });
    expect(log.html).toContain(`/quote/${quote.customerToken}`);
    expect(log.html).not.toContain(quote.id);
    const r1 = await prisma.quoteRevision.findFirstOrThrow({ where: { quoteId: quote.id, number: 1 } });
    expect(r1.status).toBe("SENT");
    expect(r1.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    // Sent revisions can't be edited.
    await expect(quotes.saveRevision(actor, quote.id, {} as RevisionInput)).rejects.toThrow(/can't be changed/);

    // Revision 2: the customer still sees revision 1 until it is sent.
    await quotes.createRevision(actor, quote.id);
    expect((await loadCustomerQuote(quote.customerToken!))!.view.revision!.number).toBe(1);
    await priceDraft(quote.id, undefined, { depositType: "FIXED_AMOUNT", depositAmountCents: 50000 });
    await quotes.sendQuote(actor, quote.id);
    expect(await prisma.emailLog.count({ where: { template: "quote_revised" } })).toBe(1);
    expect((await prisma.quoteRevision.findUniqueOrThrow({ where: { id: r1.id } })).status).toBe("SUPERSEDED");

    // Accepting the superseded revision is refused.
    const accept = { name: "Jamie Rivers", agreeTerms: true, agreeDeposit: true };
    await expect(quotes.acceptQuote(quote.customerToken!, { ...accept, revisionNumber: 1 }, meta)).rejects.toThrow(/updated/);
    // Missing confirmations are refused.
    await expect(quotes.acceptQuote(quote.customerToken!, { ...accept, revisionNumber: 2, agreeDeposit: false }, meta)).rejects.toThrow(/confirm/);
    // A bad token is refused.
    await expect(quotes.acceptQuote("x".repeat(43), { ...accept, revisionNumber: 2 }, meta)).rejects.toThrow(/not valid/);

    const { order } = await quotes.acceptQuote(quote.customerToken!, { ...accept, revisionNumber: 2 }, meta);
    const r2 = await prisma.quoteRevision.findFirstOrThrow({ where: { quoteId: quote.id, number: 2 } });
    expect(r2).toMatchObject({ status: "ACCEPTED", acceptedName: "Jamie Rivers", acceptedIp: meta.ip, acceptedUserAgent: meta.userAgent });
    const snap = r2.acceptedSnapshot as unknown as AcceptedSnapshot;
    expect(snap).toMatchObject({ revisionNumber: 2, quoteNumber: "WMWQ-2001", totals: { totalCents: r2.totalCents, depositCents: 50000 }, terms: "Deposit due to begin." });
    expect(snap.agreements).toHaveLength(2);
    expect(await prisma.quoteRequest.findUniqueOrThrow({ where: { id: quote.id } })).toMatchObject({ status: "ACCEPTED", acceptedRevisionId: r2.id });
    // Accepted twice? No.
    await expect(quotes.acceptQuote(quote.customerToken!, { ...accept, revisionNumber: 2 }, meta)).rejects.toThrow(/already been accepted/);

    // The order copies the accepted revision; ONE invoice for the whole total is issued at once, with the deposit required.
    expect(order).toMatchObject({ number: "WMWO-2001", productionStatus: "AWAITING_DEPOSIT", paymentStatus: "DEPOSIT_DUE", depositCents: 50000, totalCents: r2.totalCents });
    expect(await prisma.invoice.count()).toBe(1);
    const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } });
    expect(invoice).toMatchObject({ number: "WMWI-2001", kind: "FULL", status: "DEPOSIT_DUE", totalCents: r2.totalCents, depositCents: 50000, amountPaidCents: 0, sentAt: expect.any(Date) });
    // Offline: the acceptance email carries the payment instructions — no "we'll send an invoice".
    const accepted = await prisma.emailLog.findFirstOrThrow({ where: { template: "quote_accepted" } });
    expect(accepted.html).not.toMatch(/send (you )?an invoice/i);

    // Later edits to the catalog or quote don't change the frozen acceptance.
    await prisma.product.updateMany({ data: { name: "Renamed", basePriceCents: 1 } });
    const again = (await prisma.quoteRevision.findUniqueOrThrow({ where: { id: r2.id } })).acceptedSnapshot as unknown as AcceptedSnapshot;
    expect(again.lines[0]!.description).toBe("The Ridge Dining Table");
  });

  it("records views, expiry (viewable but not acceptable), extension and decline", async () => {
    const { quote } = await requestQuote();
    await priceDraft(quote.id);
    await quotes.sendQuote(actor, quote.id);
    const loaded = (await loadCustomerQuote(quote.customerToken!))!;
    await quotes.recordQuoteView(loaded.internal.quoteId, loaded.internal.revisionId!, meta);
    expect((await prisma.quoteRequest.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe("VIEWED");
    expect(await prisma.customerActivity.count({ where: { type: "quote.viewed" } })).toBe(1);
    await quotes.recordQuoteView(loaded.internal.quoteId, loaded.internal.revisionId!, meta);
    expect(await prisma.customerActivity.count({ where: { type: "quote.viewed" } })).toBe(1); // first view only

    await prisma.quoteRevision.updateMany({ where: { quoteId: quote.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = (await loadCustomerQuote(quote.customerToken!))!.view;
    expect(expired.status).toBe("EXPIRED");
    expect(expired.revision).not.toBeNull(); // still viewable
    expect(expired.blocker).toMatch(/expired/);
    await expect(quotes.acceptQuote(quote.customerToken!, { revisionNumber: 1, name: "Jamie", agreeTerms: true, agreeDeposit: true }, meta)).rejects.toThrow(/expired/);

    await quotes.extendQuote(actor, quote.id, new Date(Date.now() + 7 * 86_400_000));
    expect((await prisma.quoteRequest.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe("VIEWED");
    expect((await loadCustomerQuote(quote.customerToken!))!.view.blocker).toBeNull();

    await quotes.declineQuote(quote.customerToken!, { revisionNumber: 1, reason: "Went with a smaller table" }, meta);
    expect(await prisma.quoteRequest.findUniqueOrThrow({ where: { id: quote.id } })).toMatchObject({ status: "DECLINED" });
    expect(await prisma.quoteRevision.findFirstOrThrow({ where: { quoteId: quote.id } })).toMatchObject({ status: "DECLINED", declineReason: "Went with a smaller table" });
    await expect(quotes.acceptQuote(quote.customerToken!, { revisionNumber: 1, name: "Jamie", agreeTerms: true, agreeDeposit: true }, meta)).rejects.toThrow(/declined/);
  });

  it("customer views expose no internal data", async () => {
    const { quote } = await requestQuote();
    await prisma.internalNote.create({ data: { body: "SECRET margin 62%", quoteRequestId: quote.id } });
    await prisma.quoteRequest.update({ where: { id: quote.id }, data: { notes: "customer note" } });
    await priceDraft(quote.id);
    // Drafts are never shown.
    expect((await loadCustomerQuote(quote.customerToken!))!.view.revision).toBeNull();
    await quotes.sendQuote(actor, quote.id);
    const { view } = (await loadCustomerQuote(quote.customerToken!))!;
    const json = JSON.stringify(view);
    expect(json).not.toContain("SECRET");
    expect(json).not.toContain(quote.id);
    expect(json).not.toMatch(/"id"|productId|configuration|createdById|internal/i);
    expect(await loadCustomerQuote("not-a-token")).toBeNull();
    expect(await loadCustomerQuote("A".repeat(43))).toBeNull();
  });

  it("offline payments on the one invoice: deposit, partial, final balance on the same invoice, production advance", async () => {
    const { quote } = await requestQuote();
    await priceDraft(quote.id);
    await quotes.sendQuote(actor, quote.id);
    const { order } = await quotes.acceptQuote(quote.customerToken!, { revisionNumber: 1, name: "Jamie Rivers", agreeTerms: true, agreeDeposit: true }, meta);
    const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } });
    const total = order.totalCents;
    expect(invoice.totalCents).toBe(total);
    expect(invoice.depositCents).toBe(Math.floor((total * 5000 * 2 + 10000) / 20000));
    await expect(invoices.sendInvoice(actor, invoice.id)).rejects.toThrow(/already been sent/);
    await invoices.resendInvoice(actor, invoice.id);
    expect((await prisma.emailLog.findFirstOrThrow({ where: { template: "invoice_sent" } })).html).toContain(`/invoice/${invoice.publicToken}`);

    const base = { invoiceId: invoice.id, receivedAt: new Date(), reference: "1042", notes: null, sendReceipt: true };
    await expect(payments.recordManualPayment(actor, { ...base, amountCents: 100, method: "STRIPE_ONLINE" })).rejects.toBeInstanceOf(SalesError);
    await expect(payments.recordManualPayment(actor, { ...base, amountCents: total + 1, method: "CASH" })).rejects.toThrow(/more than/);

    // Part of the deposit in cash, the rest by cleared check.
    await payments.recordManualPayment(actor, { ...base, amountCents: 20000, method: "CASH" });
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "DEPOSIT_DUE", amountPaidCents: 20000 });
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ paymentStatus: "DEPOSIT_DUE", productionStatus: "AWAITING_DEPOSIT" });
    const second = await payments.recordManualPayment(actor, { ...base, amountCents: invoice.depositCents - 20000, method: "CHECK", checkStatus: "SUCCEEDED" });
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "PARTIALLY_PAID", amountPaidCents: invoice.depositCents });
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ paymentStatus: "PARTIALLY_PAID", productionStatus: "ORDER_CONFIRMED" });
    expect(await prisma.payment.count({ where: { source: "STRIPE" } })).toBe(0); // never a fake Stripe record

    // Voiding a mistaken payment re-opens the deposit; the record is kept.
    await payments.voidManualPayment(actor, second.id, "Entered twice");
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "DEPOSIT_DUE", amountPaidCents: 20000 });
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ status: "VOIDED", voidReason: "Entered twice" });
    await payments.recordManualPayment(actor, { ...base, amountCents: invoice.depositCents - 20000, method: "BANK_TRANSFER", sendReceipt: false });
    await expect(invoices.voidInvoice(actor, invoice.id, "oops")).rejects.toThrow(/has payments/);

    // Final balance: same invoice, no second invoice.
    await invoices.markBalanceDue(actor, invoice.id);
    expect(await prisma.invoice.count()).toBe(1);
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "BALANCE_DUE", balanceDueAt: expect.any(Date), balanceRequestedById: actor.id });
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ paymentStatus: "BALANCE_DUE" });
    await payments.recordManualPayment(actor, { ...base, amountCents: total - invoice.depositCents, method: "CHECK", checkStatus: "SUCCEEDED" });
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "PAID", amountPaidCents: total });
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ paymentStatus: "PAID" });

    // Refund bookkeeping (no deletion).
    const p = await prisma.payment.findFirstOrThrow({ where: { invoiceId: invoice.id, type: "FINAL_BALANCE" } });
    await payments.recordRefund(actor, p.id, 5000, "Scratch on delivery");
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: "PARTIALLY_REFUNDED", refundedCents: 5000 });
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "BALANCE_DUE" });

    // Customer invoice/order pages.
    const iv = (await customerInvoiceView(invoice.publicToken!))!;
    expect(iv).toMatchObject({ number: invoice.number, remainingCents: 5000, payHref: null });
    expect(JSON.stringify(iv)).not.toContain(invoice.id);
    expect(JSON.stringify(iv)).not.toMatch(/1042|Entered twice|Scratch on delivery/); // references and internal notes never reach the customer
    const ov = (await customerOrderView(order.customerToken!))!;
    expect(ov).toMatchObject({ number: "WMWO-2001", productionStatus: "ORDER_CONFIRMED", balanceCents: 5000 });
    expect(JSON.stringify(ov)).not.toMatch(/productionNotes|"id"/);
    expect(await customerInvoiceView((await prisma.invoice.create({ data: { number: "WMI-9", customerName: "x", customerEmail: "x@x.com", publicToken: "D".repeat(43) } })).publicToken!)).toBeNull(); // drafts hidden
  });

  it("production updates email the customer for meaningful stages, unless unticked", async () => {
    const { quote } = await requestQuote();
    await priceDraft(quote.id, undefined, { depositType: "NONE" });
    await quotes.sendQuote(actor, quote.id);
    const { order } = await quotes.acceptQuote(quote.customerToken!, { revisionNumber: 1, name: "Jamie", agreeTerms: true, agreeDeposit: true }, meta);
    expect(order).toMatchObject({ productionStatus: "ORDER_CONFIRMED", paymentStatus: "UNPAID" });
    expect(await prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } })).toMatchObject({ kind: "FULL", status: "OPEN", depositCents: 0 });
    const base: OrderUpdateInput = { productionStatus: "IN_PRODUCTION", deliveryDate: null, deliveryAddress: null, deliveryNotes: null, estimatedCompletion: "March", productionNotes: "Use board #12", customerNotes: null, notifyCustomer: false };
    expect(await orders.updateOrder(actor, order.id, base)).toMatchObject({ productionChanged: true, notification: "SUPPRESSED" });
    expect(await prisma.emailLog.count({ where: { template: "order_in_production" } })).toBe(0);
    await orders.updateOrder(actor, order.id, { ...base, productionStatus: "DELIVERY_SCHEDULED", deliveryDate: new Date("2026-11-02T15:00:00Z"), deliveryWindow: "9am–12pm", deliveryMethod: "WHITE_GLOVE", notifyCustomer: true });
    const sched = await prisma.emailLog.findFirstOrThrow({ where: { template: "delivery_scheduled" } });
    expect(sched.html).toMatch(/November 2, 2026/);
    expect(sched.html).toContain("9am–12pm");
    expect(sched.html).toContain("White glove delivery");
    await orders.updateOrder(actor, order.id, { ...base, productionStatus: "COMPLETED", notifyCustomer: true });
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ productionStatus: "COMPLETED", completedAt: expect.any(Date) });
    expect((await prisma.quoteRequest.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe("COMPLETED");
    expect(await prisma.statusEvent.count({ where: { orderId: order.id } })).toBeGreaterThanOrEqual(4);
  });

  it("older invoices sent through Stripe Invoicing still reconcile from idempotent webhooks", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_x");
    setInvoicingProviderForTests(fakeStripe().provider);
    const { quote } = await requestQuote();
    await priceDraft(quote.id, undefined, { depositType: "NONE" });
    await quotes.sendQuote(actor, quote.id);
    const { order } = await quotes.acceptQuote(quote.customerToken!, { revisionNumber: 1, name: "Jamie", agreeTerms: true, agreeDeposit: true }, meta);
    const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } });
    // As if it had been mirrored to Stripe before this change.
    await prisma.invoice.update({ where: { id: invoice.id }, data: { stripeInvoiceId: "in_old", stripeHostedInvoiceUrl: "https://invoice.stripe.com/i/in_old", balanceDueAt: new Date() } });
    const paid = { id: "evt_1", type: "invoice.paid", data: { object: { id: "in_old", status: "paid", amount_paid: invoice.totalCents, payment_intent: "pi_1", status_transitions: { paid_at: 1_790_000_000 } } } };
    expect(await payments.processStripeEvent(paid)).toBe("processed");
    expect(await payments.processStripeEvent(paid)).toBe("duplicate");
    expect(await payments.processStripeEvent({ ...paid, id: "evt_2", type: "invoice.payment_succeeded" })).toBe("processed");
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.payment.findFirstOrThrow()).toMatchObject({ source: "STRIPE", method: "STRIPE_ONLINE", amountCents: invoice.totalCents, stripePaymentIntentId: "pi_1" });
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "PAID" });
    expect(await payments.processStripeEvent({ id: "evt_3", type: "charge.refunded", data: { object: { id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000 } } })).toBe("processed");
    expect(await prisma.payment.findFirstOrThrow()).toMatchObject({ status: "PARTIALLY_REFUNDED", refundedCents: 1000 });
    expect(await payments.processStripeEvent({ id: "evt_4", type: "invoice.paid", data: { object: { id: "in_other", amount_paid: 5 } } })).toBe("ignored");
  });

  it("sending a custom invoice emails the Wild Mountain invoice link and creates nothing in Stripe", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_x");
    const stripe = fakeStripe();
    setInvoicingProviderForTests(stripe.provider);
    await prisma.siteSetting.update({ where: { id: "default" }, data: { stripeInvoicingEnabled: true } });
    const c = await prisma.customer.create({ data: { name: "Jamie Rivers", email: "jamie@example.com" } });
    const custom = await invoices.createCustomInvoice(actor, { customerId: c.id, lines: [{ kind: "CUSTOM", description: "Extra leaf", quantity: 1, unitPriceCents: 25000, taxable: false }], dueDate: null, customerNotes: null });
    await invoices.sendInvoice(actor, custom.id);
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: custom.id } })).toMatchObject({ status: "BALANCE_DUE", stripeInvoiceId: null });
    expect((await prisma.emailLog.findFirstOrThrow({ where: { template: "invoice_sent" } })).html).toContain(`/invoice/${custom.publicToken}`);
    expect(stripe.calls).toEqual([]);
  });

  it("duplicate quote and manual acceptance", async () => {
    const { quote } = await requestQuote();
    await priceDraft(quote.id);
    await quotes.sendQuote(actor, quote.id);
    const copy = await quotes.duplicateQuote(actor, quote.id);
    expect(copy).toMatchObject({ number: "WMWQ-2002", status: "DRAFT" });
    expect(copy.customerToken).not.toBe(quote.customerToken);
    const copyRev = await prisma.quoteRevision.findUniqueOrThrow({ where: { id: copy.currentRevisionId }, include: { lineItems: true } });
    const origRev = await prisma.quoteRevision.findFirstOrThrow({ where: { quoteId: quote.id } });
    expect(copyRev).toMatchObject({ status: "DRAFT", totalCents: origRev.totalCents, acceptedAt: null, sentAt: null });

    const order = await quotes.acceptQuoteManually(actor, quote.id, "Accepted by phone 10/2");
    const rev = await prisma.quoteRevision.findFirstOrThrow({ where: { quoteId: quote.id } });
    expect(rev).toMatchObject({ status: "ACCEPTED", acceptedManuallyById: actor.id, acceptedIp: null });
    expect(await prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } })).toMatchObject({ kind: "FULL", status: "DEPOSIT_DUE" }); // issued at acceptance
  });
});
