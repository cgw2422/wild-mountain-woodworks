import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RevisionInput } from "@/lib/sales/quotes";

vi.mock("next/headers", async () => (await import("../support/next-request")).nextHeaders);
vi.mock("next/navigation", async () => (await import("../support/next-request")).nextNavigation);
vi.mock("next/cache", async () => (await import("../support/next-request")).nextCache);

const { prisma } = await import("@/lib/db");
const { createSignedInAdmin, resetRequest } = await import("../support/next-request");
const addOnActions = await import("@/app/admin/(panel)/add-ons/actions");
const sales = await import("@/app/admin/(panel)/sales-actions");
const quotes = await import("@/lib/sales/quotes");
const { loadConfigurableProduct } = await import("@/lib/pricing/load");
const { priceConfiguration } = await import("@/lib/pricing/engine");
const { parseSnapshot, selectionFromSnapshot } = await import("@/lib/pricing/snapshot");
const { loadCustomerQuote, customerInvoiceView, customerOrderView } = await import("@/lib/sales/views");
const { hasTestDb, resetDb, seedRidge } = await import("../support/db");

function form(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}
const meta = { ip: "198.51.100.7", userAgent: "Mozilla/5.0 test" };
type Selection = Parameters<typeof priceConfiguration>[1];

describe.skipIf(!hasTestDb)("admin quote builder: configuring catalog products", () => {
  let seeded: Awaited<ReturnType<typeof seedRidge>>;
  let admin: { id: string; name: string };
  let base: { id: string; white: string; match: string };
  let chairs: { id: string; style: string; xBack: string };

  beforeEach(async () => {
    await resetDb();
    resetRequest();
    await prisma.siteSetting.create({ data: { id: "default" } });
    const u = await createSignedInAdmin();
    admin = { id: u.id, name: u.name };
    seeded = await seedRidge();
    // Base Material / Finish with a conditional "Match Tabletop" (+$750 with Walnut).
    const g = await prisma.optionGroup.create({
      data: { name: "Base Material / Finish", displayName: "Base", values: { create: [{ name: "Painted White", displayName: "Painted White", priceModifierCents: 0 }, { name: "Match Tabletop", displayName: "Match Tabletop", priceModifierCents: 0, displayOrder: 1 }] } },
      include: { values: true },
    });
    base = { id: g.id, white: g.values.find((v) => v.name === "Painted White")!.id, match: g.values.find((v) => v.name === "Match Tabletop")!.id };
    await prisma.optionValuePriceRule.create({ data: { optionValueId: base.match, dependsOnValueId: seeded.ids.walnut, priceModifierCents: 75000 } });
    await prisma.productOptionGroup.create({ data: { productId: seeded.product.id, optionGroupId: g.id, displayOrder: 2 } });
    // Dining Chairs: configurable add-on, Chair Style sets the price per chair.
    const style = await prisma.optionGroup.create({ data: { name: "Chair Style", displayName: "Chair Style", required: true, values: { create: [{ name: "X Back", displayName: "X Back", priceModifierCents: 19250 }] } }, include: { values: true } });
    const c = await addOnActions.createAddOn(form({ name: "Dining Chairs", displayName: "Add Dining Chairs", price: "0", scope: "REUSABLE", minQuantity: "0", maxQuantity: "8", quantityEnabled: "on", quantityStep: "1", defaultQuantity: "2", active: "on" }));
    await addOnActions.attachAddOnOptionGroup(c.id!, form({ optionGroupId: style.id }));
    await addOnActions.updateAddOnOptionGroup(c.id!, style.id, form({ requiredOverride: "inherit", setsUnitPrice: "on" }));
    await addOnActions.assignAddOnToProduct(c.id!, form({ productId: seeded.product.id, priceOverride: "" }));
    chairs = { id: c.id!, style: style.id, xBack: style.values[0]!.id };
  });

  const selection = (over: Partial<Selection> = {}): Selection => ({
    options: { [seeded.ids.size]: seeded.ids.s84, [seeded.ids.wood]: seeded.ids.walnut, [base.id]: base.match },
    addOns: { [chairs.id]: 6, [seeded.ids.bench]: 1 },
    addOnOptions: { [chairs.id]: { [chairs.style]: chairs.xBack } },
    customDetails: {},
    ...over,
  });
  const newQuote = () => quotes.createManualQuote(admin, { name: "Pat Lee", email: "pat@example.com", phone: null, zipCode: "43215", address: null, notes: null, lines: [] });
  const revisionInput = (lines: RevisionInput["lines"]): RevisionInput => ({
    customerName: "Pat Lee",
    customerEmail: "pat@example.com",
    customerPhone: null,
    customerAddress: null,
    customerNotes: null,
    terms: null,
    expiresAt: null,
    leadTime: null,
    estimatedCompletion: null,
    deliveryDetails: null,
    depositType: "PERCENTAGE",
    depositPercentBps: 5000,
    depositAmountCents: null,
    taxCents: 0,
    lines,
  });
  const configuredLine = (sel: Selection, opts: { quantity?: number; overrides?: Record<string, number>; changed?: boolean; sourceId?: string | null; unitPriceCents?: number } = {}) => ({
    sourceId: opts.sourceId ?? null,
    kind: "PRODUCT" as const,
    description: "The Ridge Dining Table",
    notes: null,
    quantity: opts.quantity ?? 1,
    unitPriceCents: opts.unitPriceCents ?? 0,
    taxable: true,
    productId: seeded.product.id,
    configured: { selection: sel, priceOverrides: opts.overrides ?? {}, changed: opts.changed ?? true },
  });
  const draft = async (quoteId: string) =>
    prisma.quoteRevision.findFirstOrThrow({ where: { quoteId, status: "DRAFT" }, orderBy: { number: "desc" }, include: { lineItems: { orderBy: { position: "asc" } } } });

  it("loads every active option and prices exactly like the product page (incl. conditional prices and add-ons)", async () => {
    const forEditor = (await sales.quoteProductConfigAction(seeded.product.id))!;
    const onSite = (await loadConfigurableProduct({ id: seeded.product.id }))!;
    expect(forEditor).toEqual(onSite);
    expect(forEditor.optionGroups.map((g) => g.name)).toEqual(["Dining Table Size", "Wood Species", "Base Material / Finish"]);
    expect(forEditor.addOns.map((a) => a.name)).toEqual(expect.arrayContaining(["Matching Bench", "Add Dining Chairs"]));

    const q = await newQuote();
    const sel = selection();
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(sel, { quantity: 2 })]));
    const rev = await draft(q.id);
    const site = priceConfiguration(onSite, sel);
    // 84" + Walnut ($600 product override) + Match Tabletop with Walnut (+$750) + 6 chairs + bench, per table.
    expect(site.totalCents).toBe(120000 + 30000 + 60000 + 75000 + 6 * 19250 + 35000);
    expect(rev.totalCents).toBe(2 * site.totalCents!);
    expect(rev.depositCents).toBe(rev.totalCents / 2);
    expect(rev.balanceCents).toBe(rev.totalCents - rev.depositCents);

    const group = rev.lineItems[0]!.configGroup;
    expect(group).toMatch(/^cfg_/);
    expect(rev.lineItems.every((l) => l.configGroup === group)).toBe(true);
    // The piece at its base price, each priced option, then the add-ons — every part priced on its own.
    expect(rev.lineItems.map((l) => [l.kind, l.description, l.quantity, l.unitPriceCents])).toEqual([
      ["PRODUCT", "The Ridge Dining Table", 2, 120000],
      ["ADDON", "Size — 84 × 38", 2, 30000],
      ["ADDON", "Wood — Walnut", 2, 60000],
      ["ADDON", "Base — Match Tabletop", 2, 75000],
      ["ADDON", "Matching Bench", 2, 35000],
      ["ADDON", "Add Dining Chairs", 12, 19250],
    ]);
    expect(rev.lineItems.map((l) => l.pricing)).toEqual([
      { key: "base", calculatedUnitCents: 120000 },
      { key: `option:${seeded.ids.size}`, calculatedUnitCents: 30000 },
      { key: `option:${seeded.ids.wood}`, calculatedUnitCents: 60000 },
      { key: `option:${base.id}`, calculatedUnitCents: 75000 },
      { key: `addon:${seeded.ids.bench}`, calculatedUnitCents: 35000 },
      { key: `addon:${chairs.id}`, calculatedUnitCents: 19250 },
    ]);
    expect(rev.lineItems[0]!.notes).toBe("Size: 84 × 38\nWood: Walnut\nBase: Match Tabletop");
    const snap = parseSnapshot(rev.lineItems[0]!.configuration)!;
    expect(selectionFromSnapshot(snap)).toMatchObject({ options: sel.options, addOns: sel.addOns, addOnOptions: sel.addOnOptions });
    expect(snap.quotePricing).toEqual({ calculatedTotalCents: site.totalCents, priceOverrides: {} });
    // Defaults for the customer view: everything shown, as before these settings existed.
    expect([rev.showDiscounts, rev.showItemizedPricing]).toEqual([true, true]);
  });

  it("re-prices when the configuration changes, keeps saved prices when it doesn't, and never trusts a browser price", async () => {
    const q = await newQuote();
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(selection(), { unitPriceCents: 1 })]));
    let rev = await draft(q.id);
    const first = rev.totalCents;
    expect(first).toBeGreaterThan(1000); // the browser's $0.01 was ignored
    const head = rev.lineItems[0]!;

    // Catalog price changes later; an untouched configuration keeps its saved lines.
    await prisma.product.update({ where: { id: seeded.product.id }, data: { basePriceCents: 130000 } });
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(selection(), { changed: false, sourceId: head.id })]));
    rev = await draft(q.id);
    expect(rev.totalCents).toBe(first);
    expect(rev.lineItems[0]!.configGroup).toBe(head.configGroup);

    // Changing options (8' Pine, painted base, no chairs): priced with today's catalog, same group.
    const pine = selection({ options: { [seeded.ids.size]: seeded.ids.s60, [seeded.ids.wood]: seeded.ids.pine, [base.id]: base.white }, addOns: {}, addOnOptions: {} });
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(pine, { sourceId: rev.lineItems[0]!.id })]));
    rev = await draft(q.id);
    expect(rev.totalCents).toBe(130000);
    expect(rev.lineItems).toHaveLength(1);
    expect(rev.lineItems[0]!.configGroup).toBe(head.configGroup);

    // An invalid configuration is refused with the engine's message.
    await expect(quotes.saveRevision(admin, q.id, revisionInput([configuredLine({ options: {}, addOns: {} })]))).rejects.toThrow(/choose a size/i);
  });

  it("overrides any part's unit price on its own (lower, higher or $0) and keeps every calculated price internally", async () => {
    const q = await newQuote();
    const sel = selection();
    const overrides = { base: 100000, [`option:${base.id}`]: 0, [`addon:${chairs.id}`]: 20000, "addon:not-a-part": 5 };
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(sel, { quantity: 2, overrides })]));
    const rev = await draft(q.id);
    const site = priceConfiguration((await loadConfigurableProduct({ id: seeded.product.id }))!, sel).totalCents!;
    // Per table: $1,000 base (was $1,200), match tabletop $0 (was $750), chairs 6 × $200 (were $192.50).
    const perTable = 100000 + 30000 + 60000 + 0 + 35000 + 6 * 20000;
    expect(rev.totalCents).toBe(2 * perTable);
    const byKey = Object.fromEntries(rev.lineItems.map((l) => [(l.pricing as { key: string }).key, l]));
    expect(byKey.base).toMatchObject({ unitPriceCents: 100000, lineTotalCents: 200000, pricing: { calculatedUnitCents: 120000 } });
    // Set to $0, it stays a line so the change is visible (and can be shown struck through).
    expect(byKey[`option:${base.id}`]).toMatchObject({ unitPriceCents: 0, pricing: { calculatedUnitCents: 75000 } });
    // Multi-unit: the unit price changes and the extended total follows.
    expect(byKey[`addon:${chairs.id}`]).toMatchObject({ quantity: 12, unitPriceCents: 20000, lineTotalCents: 240000, pricing: { calculatedUnitCents: 19250 } });
    const snap = parseSnapshot(byKey.base!.configuration)!;
    // Unknown parts are dropped; the calculated total stays for reference.
    expect(snap.quotePricing).toEqual({ calculatedTotalCents: site, priceOverrides: { base: 100000, [`option:${base.id}`]: 0, [`addon:${chairs.id}`]: 20000 } });

    // Changing only prices keeps the saved calculated prices — even after the catalog changes.
    await prisma.product.update({ where: { id: seeded.product.id }, data: { basePriceCents: 150000 } });
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(sel, { quantity: 2, changed: false, sourceId: byKey.base!.id, overrides: { base: 110000 } })]));
    let after = await draft(q.id);
    expect(after.lineItems[0]).toMatchObject({ unitPriceCents: 110000, pricing: { key: "base", calculatedUnitCents: 120000 } });
    expect(after.totalCents).toBe(2 * (site - 10000));
    // Reset all: back to the calculated prices.
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(sel, { quantity: 2, changed: false, sourceId: after.lineItems[0]!.id })]));
    after = await draft(q.id);
    expect(after.totalCents).toBe(2 * site);
    expect(after.lineItems.every((l) => (l.pricing as { calculatedUnitCents: number }).calculatedUnitCents === l.unitPriceCents)).toBe(true);

    const log = await prisma.activityLog.findFirstOrThrow({ where: { type: "quote.pricing_changed", entityId: q.id }, orderBy: { createdAt: "desc" } });
    expect(log.message).toMatch(/reset to calculated \$1,200/);
  });

  it("keeps the automatic sale separate from manual discounts", async () => {
    await prisma.product.update({ where: { id: seeded.product.id }, data: { saleEnabled: true, saleType: "PERCENT", salePercentBps: 2000, saleStartsAt: new Date(Date.now() - 86_400_000), saleEndsAt: new Date(Date.now() + 86_400_000) } });
    const q = await newQuote();
    const sel = selection({ addOns: {}, addOnOptions: {} });
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(sel, { overrides: { [`option:${seeded.ids.wood}`]: 50000 } })]));
    const rev = await draft(q.id);
    const sale = rev.lineItems.find((l) => l.kind === "DISCOUNT")!;
    expect(sale).toMatchObject({ description: "Sale (20% off) — The Ridge Dining Table", unitPriceCents: -24000, pricing: { key: "sale", calculatedUnitCents: -24000 } });
    const { pricingSummary } = await import("@/lib/sales/presentation");
    expect(pricingSummary(rev.lineItems.map((l) => ({ ...l, kind: l.kind as "PRODUCT" })))).toMatchObject({ saleSavingsCents: 24000, manualDiscountCents: 10000, totalSavingsCents: 34000 });
    // An edited sale amount no longer advertises the sale's percentage.
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(sel, { changed: false, sourceId: rev.lineItems[0]!.id, overrides: { sale: 30000 } })]));
    const edited = (await draft(q.id)).lineItems.find((l) => l.kind === "DISCOUNT")!;
    expect(edited).toMatchObject({ description: "Sale — The Ridge Dining Table", unitPriceCents: -30000 });
  });

  it("shows customers original prices and savings, or final prices only, itemized or as one package — on the quote, order and invoice", async () => {
    await prisma.product.update({ where: { id: seeded.product.id }, data: { saleEnabled: true, saleType: "PERCENT", salePercentBps: 2000, saleStartsAt: new Date(Date.now() - 86_400_000), saleEndsAt: new Date(Date.now() + 86_400_000) } });
    const q = await newQuote();
    const sel = selection();
    const lines = [configuredLine(sel, { overrides: { [`addon:${chairs.id}`]: 15000 } }), { sourceId: null, kind: "DELIVERY" as const, description: "Delivery", notes: null, quantity: 1, unitPriceCents: 25000, taxable: false, productId: null }];
    const save = async (display: { showDiscounts: boolean; showItemizedPricing: boolean }) => {
      await quotes.saveRevision(admin, q.id, { ...revisionInput(lines), ...display });
      await quotes.sendQuote(admin, q.id);
      const quote = await prisma.quoteRequest.findUniqueOrThrow({ where: { id: q.id } });
      const view = (await loadCustomerQuote(quote.customerToken!))!.view;
      await quotes.createRevision(admin, q.id);
      return view;
    };
    const site = priceConfiguration((await loadConfigurableProduct({ id: seeded.product.id }))!, sel);
    const quoted = site.totalCents! - 6 * (19250 - 15000);

    // 1. Discounts shown, itemized: chairs struck through at $192.50, the sale line, total savings.
    let view = await save({ showDiscounts: true, showItemizedPricing: true });
    let r = view.revision!;
    expect(r.totals.totalCents).toBe(quoted + 25000);
    expect(r.lines.find((l) => l.description === "Add Dining Chairs")).toMatchObject({ unitPriceCents: 15000, originalUnitPriceCents: 19250, originalLineTotalCents: 6 * 19250, nested: true });
    expect(r.lines.find((l) => l.kind === "DISCOUNT")).toMatchObject({ lineTotalCents: -site.savingsCents });
    expect(r.totals.savingsCents).toBe(site.savingsCents + 6 * 4250);
    expect(r.totals.savingsPercent).toBe(Math.floor(((site.savingsCents + 6 * 4250) * 100) / (r.totals.subtotalCents + 6 * 4250)));

    // 2. Final prices only: no originals, no sale line (folded into the piece), no savings — same total.
    view = await save({ showDiscounts: false, showItemizedPricing: true });
    r = view.revision!;
    expect(r.totals.totalCents).toBe(quoted + 25000);
    expect(r.lines.some((l) => l.kind === "DISCOUNT" || l.originalUnitPriceCents != null)).toBe(false);
    expect(r.totals).toMatchObject({ discountCents: 0 });
    expect(r.totals.savingsCents).toBeUndefined();
    expect(r.lines[0]).toMatchObject({ kind: "PRODUCT", lineTotalCents: 120000 - site.savingsCents });
    expect(r.lines.reduce((s, l) => s + l.lineTotalCents, 0)).toBe(r.totals.totalCents);
    const json = JSON.stringify(view);
    for (const hidden of ["19250", "1925", "pricing", "calculated", "Sale"]) expect(json).not.toContain(hidden);

    // 3. Package price: one line with the whole configuration (chairs included), no component prices.
    view = await save({ showDiscounts: false, showItemizedPricing: false });
    r = view.revision!;
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]).toMatchObject({ description: "The Ridge Dining Table", quantity: 1, lineTotalCents: quoted, unitPriceCents: quoted });
    expect(r.lines[0]!.notes).toBe("Size: 84 × 38\nWood: Walnut\nBase: Match Tabletop\nMatching Bench: 1\nAdd Dining Chairs: 6 — Chair Style: X Back");
    expect(r.lines[1]).toMatchObject({ description: "Delivery", lineTotalCents: 25000 });
    expect(JSON.stringify(view)).not.toContain("15000");

    // 4. Package with discounts: the package's original price struck through.
    view = await save({ showDiscounts: true, showItemizedPricing: false });
    r = view.revision!;
    expect(r.lines[0]).toMatchObject({ lineTotalCents: quoted, originalLineTotalCents: site.totalCents! + site.savingsCents });
    expect(r.totals.savingsCents).toBe(site.savingsCents + 6 * 4250);

    // The order and invoice keep showing prices the way the accepted quote did.
    await quotes.saveRevision(admin, q.id, { ...revisionInput(lines), showDiscounts: false, showItemizedPricing: false });
    await quotes.sendQuote(admin, q.id);
    const quote = await prisma.quoteRequest.findUniqueOrThrow({ where: { id: q.id } });
    const accepted = await quotes.acceptQuote(quote.customerToken!, { revisionNumber: 5, name: "Pat Lee", agreeTerms: true, agreeDeposit: true }, meta);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: accepted.order.id }, include: { items: true } });
    expect(order.items.filter((i) => i.pricing).length).toBe(order.items.length - 1);
    const orderView = (await customerOrderView(order.customerToken!))!;
    expect(orderView.items.map((i) => i.description)).toEqual(["The Ridge Dining Table", "Delivery"]);
    expect(orderView.items[0]).toMatchObject({ lineTotalCents: quoted });
    const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } });
    const invoiceView = (await customerInvoiceView(invoice.publicToken!))!;
    expect(invoiceView.lines).toHaveLength(2);
    expect(invoiceView.totals).toMatchObject({ totalCents: quoted + 25000, discountCents: 0 });
    expect(JSON.stringify(invoiceView)).not.toContain("19250");
    const acceptedSnap = (await prisma.quoteRevision.findFirstOrThrow({ where: { quoteId: q.id, status: "ACCEPTED" } })).acceptedSnapshot as { display: unknown };
    expect(acceptedSnap.display).toEqual({ showDiscounts: false, showItemizedPricing: false });
  });

  it("reopens an older single total override as a base price override, quoting the same amount", async () => {
    const { savedPriceOverrides, linesFromSnapshot } = await import("@/lib/sales/configured-lines");
    const { lineTotal } = await import("@/lib/sales/totals");
    const q = await newQuote();
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(selection())]));
    const snap = parseSnapshot((await draft(q.id)).lineItems[0]!.configuration)!;
    const legacy = { ...snap, quotePricing: { calculatedTotalCents: snap.totalCents, overrideTotalCents: 450000 } };
    const overrides = savedPriceOverrides(legacy);
    expect(Object.keys(overrides)).toEqual(["base"]);
    expect(linesFromSnapshot(legacy, 2, null, overrides).reduce((s, l) => s + lineTotal(l), 0)).toBe(900000);
  });

  it("applies an active sale like the website: the sale on the core price as its own line", async () => {
    await prisma.product.update({ where: { id: seeded.product.id }, data: { saleEnabled: true, saleType: "PERCENT", salePercentBps: 2000, saleStartsAt: new Date(Date.now() - 86_400_000), saleEndsAt: new Date(Date.now() + 86_400_000) } });
    const q = await newQuote();
    const sel = selection({ addOns: {}, addOnOptions: {} });
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(sel)]));
    const rev = await draft(q.id);
    const site = priceConfiguration((await loadConfigurableProduct({ id: seeded.product.id }))!, sel);
    expect(rev.totalCents).toBe(site.totalCents);
    expect(rev.lineItems.map((l) => l.kind)).toEqual(["PRODUCT", "ADDON", "ADDON", "ADDON", "DISCOUNT"]);
    expect(rev.lineItems[0]!.unitPriceCents).toBe(120000); // the regular base price; the sale is its own line
    expect(rev.lineItems[4]!.lineTotalCents).toBe(-site.savingsCents);
  });

  it("carries the configuration through revisions, customer review, acceptance, order and invoice", async () => {
    const q = await newQuote();
    await quotes.saveRevision(admin, q.id, revisionInput([configuredLine(selection()), { sourceId: null, kind: "DELIVERY", description: "Delivery", notes: null, quantity: 1, unitPriceCents: 25000, taxable: false, productId: null }]));
    await quotes.sendQuote(admin, q.id);
    const sent = await prisma.quoteRevision.findFirstOrThrow({ where: { quoteId: q.id, status: "SENT" }, include: { lineItems: { orderBy: { position: "asc" } } } });

    // A new revision keeps the configuration (and its saved prices) as one group.
    await quotes.createRevision(admin, q.id);
    const rev2 = await draft(q.id);
    expect(rev2.lineItems.map((l) => [l.kind, l.unitPriceCents, l.configGroup])).toEqual(sent.lineItems.map((l) => [l.kind, l.unitPriceCents, l.configGroup]));
    expect(parseSnapshot(rev2.lineItems[0]!.configuration)!.selection).toEqual(parseSnapshot(sent.lineItems[0]!.configuration)!.selection);
    // The catalog changes; the sent revision never does.
    await prisma.product.update({ where: { id: seeded.product.id }, data: { basePriceCents: 999900 } });
    expect(await prisma.quoteRevision.findUniqueOrThrow({ where: { id: sent.id }, include: { lineItems: { orderBy: { position: "asc" } } } })).toEqual(sent);
    await quotes.saveRevision(admin, q.id, revisionInput([{ ...configuredLine(selection(), { changed: false, sourceId: rev2.lineItems[0]!.id }) }, { sourceId: rev2.lineItems.at(-1)!.id, kind: "DELIVERY", description: "Delivery", notes: null, quantity: 1, unitPriceCents: 25000, taxable: false, productId: null }]));
    await quotes.sendQuote(admin, q.id);

    const quote = await prisma.quoteRequest.findUniqueOrThrow({ where: { id: q.id } });
    const view = (await loadCustomerQuote(quote.customerToken!))!.view;
    expect(view.revision!.lines[0]).toMatchObject({ description: "The Ridge Dining Table", notes: "Size: 84 × 38\nWood: Walnut\nBase: Match Tabletop" });
    expect(view.revision!.lines.find((l) => l.description === "Add Dining Chairs")).toMatchObject({ quantity: 6, addOn: { choices: [{ label: "Chair Style", value: "X Back" }] } });

    const r = await quotes.acceptQuote(quote.customerToken!, { revisionNumber: 2, name: "Pat Lee", agreeTerms: true, agreeDeposit: true }, meta);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: r.order.id }, include: { items: { orderBy: { position: "asc" } } } });
    expect(order.totalCents).toBe(sent.totalCents);
    expect(order.depositCents).toBe(sent.totalCents / 2);
    expect(order.items[0]).toMatchObject({ kind: "PRODUCT", notes: "Size: 84 × 38\nWood: Walnut\nBase: Match Tabletop" });
    expect(parseSnapshot(order.items[0]!.configuration)!.selection).toBeDefined();
    const orderView = (await customerOrderView(order.customerToken!))!;
    expect(orderView.items.find((i) => i.description === "Add Dining Chairs")).toMatchObject({ quantity: 6, addOn: { choices: [{ label: "Chair Style", value: "X Back" }] } });
    const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } });
    expect(invoice.totalCents).toBe(sent.totalCents);
    const invoiceView = (await customerInvoiceView(invoice.publicToken!))!;
    expect(invoiceView.lines[0]).toMatchObject({ notes: "Size: 84 × 38\nWood: Walnut\nBase: Match Tabletop" });
  });

  it("saves through the admin action (validated payload; choices only)", async () => {
    const q = await newQuote();
    const payload = {
      customerName: "Pat Lee",
      customerEmail: "pat@example.com",
      depositType: "PERCENTAGE",
      depositPercent: "50",
      taxCents: 0,
      showDiscounts: false,
      showItemizedPricing: false,
      lines: [{ ...configuredLine(selection(), { quantity: 1, overrides: { base: 99000 } }), notes: "", unitPriceCents: 0 }],
    };
    expect(await sales.saveQuoteRevisionAction(q.id, form({ payload: JSON.stringify(payload) }))).toMatchObject({ ok: true });
    const rev = await draft(q.id);
    expect(rev.lineItems[0]!.configGroup).toMatch(/^cfg_/);
    expect(rev.lineItems[0]).toMatchObject({ unitPriceCents: 99000, pricing: { key: "base", calculatedUnitCents: 120000 } });
    expect([rev.showDiscounts, rev.showItemizedPricing]).toEqual([false, false]);
    // Malformed choices and negative prices are rejected by validation.
    const bad = { ...payload, lines: [{ ...payload.lines[0], configured: { selection: { options: { x: 5 } }, priceOverrides: {}, changed: true } }] };
    expect(await sales.saveQuoteRevisionAction(q.id, form({ payload: JSON.stringify(bad) }))).toMatchObject({ ok: false });
    const negative = { ...payload, lines: [{ ...payload.lines[0], configured: { selection: selection(), priceOverrides: { base: -100 }, changed: true } }] };
    expect(await sales.saveQuoteRevisionAction(q.id, form({ payload: JSON.stringify(negative) }))).toMatchObject({ ok: false });
  });

  it("existing quotes without configurations still save and price exactly as before", async () => {
    const q = await quotes.createManualQuote(admin, { name: "Pat Lee", email: "pat@example.com", phone: null, zipCode: "43215", address: null, notes: null, lines: [{ kind: "PRODUCT", description: "Custom bench", notes: "Walnut", quantity: 1, unitPriceCents: 80000, taxable: true, productId: null, configuration: null }] });
    const rev = await draft(q.id);
    await quotes.saveRevision(admin, q.id, revisionInput([{ sourceId: rev.lineItems[0]!.id, kind: "PRODUCT", description: "Custom bench", notes: "Walnut", quantity: 2, unitPriceCents: 85000, taxable: true, productId: null }]));
    const after = await draft(q.id);
    expect(after.lineItems.map((l) => [l.description, l.quantity, l.unitPriceCents, l.configGroup])).toEqual([["Custom bench", 2, 85000, null]]);
    expect(after.totalCents).toBe(170000);
  });

  it("starting a quote from a product adds it as a configured product with the website's defaults", async () => {
    const res = await sales.createManualQuoteAction(form({ name: "Pat Lee", email: "pat@example.com", productId: seeded.product.id }));
    expect(res).toMatchObject({ ok: true });
    const rev = await draft(res.id!);
    const site = (await loadConfigurableProduct({ id: seeded.product.id }))!;
    const { defaultSelection } = await import("@/lib/pricing/engine");
    expect(rev.totalCents).toBe(priceConfiguration(site, defaultSelection(site)).totalCents);
    expect(rev.lineItems[0]!.configGroup).toMatch(/^cfg_/);
  });

  it("website requests become an editable configured group too", async () => {
    const { createConfigurationQuote } = await import("@/lib/services/submissions");
    const req = await createConfigurationQuote({ name: "Jamie", email: "jamie@example.com", phone: null, zipCode: "43215", timeline: null, notes: null, productId: seeded.product.id, selection: { ...selection(), addOns: {}, addOnOptions: {}, customDetails: {} } });
    const rev = await draft(req.id);
    expect(new Set(rev.lineItems.map((l) => l.configGroup)).size).toBe(1);
    expect(rev.lineItems[0]!.configGroup).toMatch(/^cfg_/);
  });

  it("only staff who can price quotes get the configurator data", async () => {
    resetRequest();
    await createSignedInAdmin({ role: "EDITOR", email: "editor@example.com" });
    expect(await sales.quoteProductConfigAction(seeded.product.id)).toBeNull(); // editors can't see pricing
    resetRequest();
    await expect(sales.quoteProductConfigAction(seeded.product.id)).rejects.toThrow(/REDIRECT \/admin\/login/); // signed out
  });
});
