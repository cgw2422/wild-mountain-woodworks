import { describe, expect, it } from "vitest";
import { priceConfiguration } from "@/lib/pricing/engine";
import { resolveConfigurableProduct } from "@/lib/pricing/resolve";
import { configuredProductLines, priceComponents } from "@/lib/sales/configured-lines";
import { lineTotal } from "@/lib/sales/totals";
import { ridgeRecord } from "../support/fixtures";

const sum = (lines: Array<{ kind: "PRODUCT" | "ADDON" | "DISCOUNT" | "CUSTOM" | "DELIVERY" | "INSTALLATION" | "FEE"; quantity: number; unitPriceCents: number }>) => lines.reduce((s, l) => s + lineTotal(l), 0);

describe("quote lines from a configured product (shared by the quote editor and the server)", () => {
  it("total always equals the product page's price × pieces", () => {
    const p = resolveConfigurableProduct(ridgeRecord());
    for (const size of ["size-60", "size-84", "size-96"])
      for (const wood of ["wood-pine", "wood-walnut"])
        for (const bench of [0, 2])
          for (const qty of [1, 3]) {
            const sel = { options: { size, wood }, addOns: { bench, breadboard: 1 } };
            const r = configuredProductLines(p, sel, { quantity: qty, configGroup: "g" });
            if (!r.ok) throw new Error(r.message);
            expect(sum(r.lines), `${size} ${wood} ${bench} × ${qty}`).toBe(priceConfiguration(p, sel).totalCents! * qty);
            expect(r.lines.every((l) => l.configGroup === "g")).toBe(true);
          }
  });

  it("with a sale: the piece at regular price plus a sale line, totalling the sale price", () => {
    const now = new Date("2026-10-15T12:00:00Z");
    const p = resolveConfigurableProduct(ridgeRecord({ saleEnabled: true, saleType: "PERCENT", salePercentBps: 2500, saleStartsAt: new Date("2026-10-01"), saleEndsAt: new Date("2026-11-01") }), now);
    const sel = { options: { size: "size-84", wood: "wood-walnut" }, addOns: { bench: 1 } };
    const r = configuredProductLines(p, sel, { quantity: 2, configGroup: "g" });
    if (!r.ok) throw new Error(r.message);
    expect(r.lines.map((l) => [l.kind, l.pricing?.key])).toEqual([
      ["PRODUCT", "base"],
      ["ADDON", "option:size"],
      ["ADDON", "option:wood"],
      ["DISCOUNT", "sale"],
      ["ADDON", "addon:bench"],
    ]);
    expect(sum(r.lines)).toBe(priceConfiguration(p, sel).totalCents! * 2);
  });

  it("overrides replace unit prices part by part; quantities stay and the calculated prices are kept", () => {
    const p = resolveConfigurableProduct(ridgeRecord());
    const sel = { options: { size: "size-84", wood: "wood-walnut" }, addOns: { bench: 2 } };
    const calc = priceConfiguration(p, sel).totalCents!;
    const r = configuredProductLines(p, sel, { quantity: 2, priceOverrides: { "addon:bench": 30000, "option:wood": 0, nope: 1 }, configGroup: "g" });
    if (!r.ok) throw new Error(r.message);
    const bench = r.lines.find((l) => l.pricing?.key === "addon:bench")!;
    expect(bench).toMatchObject({ quantity: 4, unitPriceCents: 30000, pricing: { calculatedUnitCents: 35000 } });
    const wood = r.lines.find((l) => l.pricing?.key === "option:wood")!;
    expect(wood.unitPriceCents).toBe(0);
    expect(sum(r.lines)).toBe(2 * calc - 4 * 5000 - 2 * wood.pricing!.calculatedUnitCents);
    expect(r.snapshot.quotePricing).toEqual({ calculatedTotalCents: calc, priceOverrides: { "addon:bench": 30000, "option:wood": 0 } });
    expect(r.calculatedTotalCents).toBe(calc);
    expect(r.quotedTotalCents).toBe(sum(r.lines) / 2);
  });

  it("a $0 option isn't a line unless it is given a price", () => {
    const p = resolveConfigurableProduct(ridgeRecord());
    const sel = { options: { size: "size-60", wood: "wood-pine" }, addOns: {} };
    const zero = configuredProductLines(p, sel, { quantity: 1, configGroup: "g" });
    if (!zero.ok) throw new Error(zero.message);
    const free = priceComponents(zero.snapshot).filter((c) => c.lineOnlyWhenPriced && c.calculatedUnitCents === 0).map((c) => c.key);
    expect(free.length).toBeGreaterThan(0);
    expect(zero.lines.some((l) => free.includes(l.pricing!.key))).toBe(false);
    const priced = configuredProductLines(p, sel, { quantity: 1, priceOverrides: { [free[0]!]: 2500 }, configGroup: "g" });
    if (!priced.ok) throw new Error(priced.message);
    expect(priced.lines.find((l) => l.pricing!.key === free[0])).toMatchObject({ unitPriceCents: 2500, pricing: { calculatedUnitCents: 0 } });
  });

  it("refuses an incomplete configuration with the product page's message", () => {
    const p = resolveConfigurableProduct(ridgeRecord());
    expect(configuredProductLines(p, { options: {}, addOns: {} }, { quantity: 1, configGroup: "g" })).toMatchObject({ ok: false, message: expect.stringMatching(/choose a size/i) });
  });
});
