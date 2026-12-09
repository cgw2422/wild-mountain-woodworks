import { describe, expect, it } from "vitest";
import { presentLines, pricingSummary, type SourceLine } from "@/lib/sales/presentation";
import { computeTotals } from "@/lib/sales/totals";

// A table on a 20% sale ($1,500 → −$300), a $400 wood option reduced to $250, 4 chairs at $200 raised to $210, and delivery.
const g = "cfg_1";
const lines: SourceLine[] = [
  { kind: "PRODUCT", description: "Table", notes: "Size: 84\nWood: Walnut", quantity: 1, unitPriceCents: 150000, lineTotalCents: 150000, configGroup: g, pricing: { key: "base", calculatedUnitCents: 150000 } },
  { kind: "ADDON", description: "Wood — Walnut", notes: null, quantity: 1, unitPriceCents: 25000, lineTotalCents: 25000, configGroup: g, pricing: { key: "option:wood", calculatedUnitCents: 40000 } },
  { kind: "DISCOUNT", description: "Sale (20% off) — Table", notes: null, quantity: 1, unitPriceCents: -30000, lineTotalCents: -30000, configGroup: g, pricing: { key: "sale", calculatedUnitCents: -30000 } },
  { kind: "ADDON", description: "Chairs", notes: null, quantity: 4, unitPriceCents: 21000, lineTotalCents: 84000, configGroup: g, pricing: { key: "addon:chairs", calculatedUnitCents: 20000 }, addOn: { name: "Chairs", forProduct: "Table", choices: [{ label: "Style", value: "X Back" }] } },
  { kind: "DELIVERY", description: "Delivery", notes: null, quantity: 1, unitPriceCents: 20000, lineTotalCents: 20000 },
];
const t = computeTotals(lines, { depositType: "NONE" });
const totals = { subtotalCents: t.subtotalCents, discountCents: t.discountCents, deliveryCents: t.deliveryCents, otherChargesCents: t.otherChargesCents, taxCents: t.taxCents, totalCents: t.totalCents };
const leaks = (v: unknown) => JSON.stringify(v).match(/pricing|calculated|configGroup|40000|cfg_/);

describe("customer presentation of quote prices", () => {
  it("itemized with discounts: reduced lines struck through (never increases), the sale line, total savings", () => {
    const { lines: out, totals: shown } = presentLines(lines, totals, { showDiscounts: true, showItemizedPricing: true });
    expect(out.map((l) => [l.description, l.lineTotalCents, l.originalLineTotalCents ?? null, l.nested ?? false])).toEqual([
      ["Table", 150000, null, false],
      ["Wood — Walnut", 25000, 40000, true],
      ["Sale (20% off) — Table", -30000, null, true],
      ["Chairs", 84000, null, true],
      ["Delivery", 20000, null, false],
    ]);
    expect(shown).toMatchObject({ totalCents: t.totalCents, discountCents: 30000, savingsCents: 30000 + 15000 });
    expect(shown.savingsPercent).toBe(Math.floor((45000 * 100) / (t.subtotalCents + 15000)));
    // The struck price is the only calculated price that leaves the server, and no internal fields do.
    expect(JSON.stringify(out)).not.toMatch(/pricing|calculated|configGroup|cfg_/);
  });

  it("final prices only: no originals, the sale folded into the piece, no savings — same total", () => {
    const { lines: out, totals: shown } = presentLines(lines, totals, { showDiscounts: false, showItemizedPricing: true });
    expect(out.map((l) => [l.description, l.unitPriceCents, l.lineTotalCents])).toEqual([
      ["Table", 120000, 120000],
      ["Wood — Walnut", 25000, 25000],
      ["Chairs", 21000, 84000],
      ["Delivery", 20000, 20000],
    ]);
    expect(out.some((l) => l.originalLineTotalCents != null || l.kind === "DISCOUNT")).toBe(false);
    expect(shown).toEqual({ ...totals, subtotalCents: t.subtotalCents - 30000, discountCents: 0 });
    expect(out.reduce((s, l) => s + l.lineTotalCents, 0)).toBe(shown.totalCents);
    expect(leaks({ out, shown })).toBeNull();
  });

  it("package price: the whole configuration (add-ons and their choices included) and one price", () => {
    const hidden = presentLines(lines, totals, { showDiscounts: false, showItemizedPricing: false });
    expect(hidden.lines).toHaveLength(2);
    expect(hidden.lines[0]).toEqual({ kind: "PRODUCT", description: "Table", notes: "Size: 84\nWood: Walnut\nChairs: 4 — Style: X Back", quantity: 1, unitPriceCents: 229000, lineTotalCents: 229000, addOn: null });
    expect(hidden.totals.savingsCents).toBeUndefined();

    const shown = presentLines(lines, totals, { showDiscounts: true, showItemizedPricing: false });
    // Original: $1,500 + $400 + 4 × $200 — the chairs' increase nets against the reductions.
    expect(shown.lines[0]).toMatchObject({ lineTotalCents: 229000, originalLineTotalCents: 270000 });
    expect(shown.totals.savingsCents).toBe(270000 - 229000);
    expect(shown.totals.totalCents).toBe(t.totalCents);
  });

  it("older quotes (no configured groups or calculated prices) look exactly as before", () => {
    const plain: SourceLine[] = [
      { kind: "PRODUCT", description: "Bench", notes: "Oak", quantity: 2, unitPriceCents: 50000, lineTotalCents: 100000 },
      { kind: "DISCOUNT", description: "Returning customer", notes: null, quantity: 1, unitPriceCents: -10000, lineTotalCents: -10000 },
    ];
    const pt = { subtotalCents: 100000, discountCents: 10000, deliveryCents: 0, otherChargesCents: 0, taxCents: 0, totalCents: 90000 };
    const r = presentLines(plain, pt, { showDiscounts: true, showItemizedPricing: true });
    expect(r.lines).toEqual(plain.map((l) => ({ ...l, addOn: null })));
    expect(r.totals).toMatchObject({ ...pt, savingsCents: 10000, savingsPercent: 10 });
    // A discount line the admin added stays a line even with discounts hidden (it isn't part of a product).
    expect(presentLines(plain, pt, { showDiscounts: false, showItemizedPricing: false }).lines).toHaveLength(2);
  });

  it("internal summary keeps the automatic sale apart from manual changes", () => {
    expect(pricingSummary(lines)).toEqual({
      calculatedCents: 150000 + 40000 + 80000,
      saleSavingsCents: 30000,
      manualDiscountCents: 15000 - 4000,
      quotedCents: 229000,
      totalSavingsCents: 270000 - 229000,
      savingsPercent: Math.round((41000 * 1000) / 270000) / 10,
      hasOverrides: true,
    });
  });
});
