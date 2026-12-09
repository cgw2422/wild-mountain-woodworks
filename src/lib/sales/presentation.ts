import { parseLinePricing, type LinePricing } from "./configured-lines";
import { lineTotal, type LineKind } from "./totals";

/*
 * How a quote's lines are shown to the customer, by the revision's display
 * settings. Pure and client-safe: the customer quote, order and invoice
 * pages (through views.ts) and the admin quote editor's live preview use the
 * same function, so the preview is exactly what the customer gets.
 *
 * Calculated (original) prices are internal: they only ever leave the
 * server as a struck-through price, and only when the quote shows discounts.
 */

export interface DisplaySettings {
  /** Original prices struck through, the adjusted prices and the total savings. Off = final prices only. */
  showDiscounts: boolean;
  /** Every component's price. Off = each configured product is one package price with its full configuration. */
  showItemizedPricing: boolean;
}

/** Older quotes, orders and invoices show everything, as before these settings existed. */
export const DEFAULT_DISPLAY: DisplaySettings = { showDiscounts: true, showItemizedPricing: true };

export function displaySettingsOf(rev: { showDiscounts?: boolean | null; showItemizedPricing?: boolean | null } | null | undefined): DisplaySettings {
  return { showDiscounts: rev?.showDiscounts ?? true, showItemizedPricing: rev?.showItemizedPricing ?? true };
}

export interface CustomerAddOn {
  name: string;
  forProduct: string;
  choices: Array<{ label: string; value: string }>;
}

export interface CustomerLine {
  kind: LineKind;
  description: string;
  notes: string | null;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
  /** A configured add-on of the product line above it (e.g. Dining Chairs and their choices). */
  addOn?: CustomerAddOn | null;
  /** A priced part of the configured product above it (an option, its sale, chairs…). */
  nested?: boolean;
  /** Shown struck through: only when the quote shows discounts and this line was reduced. */
  originalUnitPriceCents?: number | null;
  originalLineTotalCents?: number | null;
}

export interface CustomerTotals {
  subtotalCents: number;
  discountCents: number;
  deliveryCents: number;
  otherChargesCents: number;
  taxCents: number;
  totalCents: number;
  /** Only when the quote shows discounts and something was saved: discounts plus reductions. */
  savingsCents?: number;
  /** Whole percent of the price before savings (rounded down, never overstated). */
  savingsPercent?: number;
}

/** A stored line (quote, order or invoice) — `pricing` is internal and never passed through. */
export interface SourceLine {
  kind: LineKind;
  description: string;
  notes: string | null;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
  addOn?: CustomerAddOn | null;
  configGroup?: string | null;
  pricing?: LinePricing | unknown;
}

type Block = { group: string | null; lines: SourceLine[] };

/** Lines in order, with each configured product's lines gathered at its first line. */
function blocks(lines: SourceLine[]): Block[] {
  const out: Block[] = [];
  const byGroup = new Map<string, Block>();
  for (const l of lines) {
    const g = l.configGroup ?? null;
    const head = g ? byGroup.get(g) : undefined;
    if (head) {
      head.lines.push(l);
      continue;
    }
    const b: Block = { group: g, lines: [l] };
    if (g) byGroup.set(g, b);
    out.push(b);
  }
  return out;
}

const calculated = (l: SourceLine) => parseLinePricing(l.pricing)?.calculatedUnitCents ?? null;

/** The plain customer line (no internal fields). */
function plain(l: SourceLine, extra: Partial<CustomerLine> = {}): CustomerLine {
  return { kind: l.kind, description: l.description, notes: l.notes, quantity: l.quantity, unitPriceCents: l.unitPriceCents, lineTotalCents: l.lineTotalCents, addOn: l.addOn ?? null, ...extra };
}

/** The original price of a reduced (never a discount or an increased) line. */
function original(l: SourceLine): Pick<CustomerLine, "originalUnitPriceCents" | "originalLineTotalCents"> {
  const calc = calculated(l);
  if (l.kind === "DISCOUNT" || calc == null || calc <= l.unitPriceCents) return {};
  return { originalUnitPriceCents: calc, originalLineTotalCents: lineTotal({ kind: l.kind, quantity: l.quantity, unitPriceCents: calc }) };
}

/** "Dining Chairs: 6 × Cross Back Chair — Wood Species: Oak · Finish: Natural" for a package's configuration list. */
function packageSpec(l: SourceLine): string {
  const choices = l.addOn?.choices.map((c) => `${c.label}: ${c.value}`).join(" · ");
  const name = l.addOn?.name ?? l.description;
  const at = name.indexOf(" — ");
  const label = at > 0 ? `${name.slice(0, at)}: ${l.quantity} × ${name.slice(at + 3)}` : `${name}: ${l.quantity}`;
  return `${label}${choices ? ` — ${choices}` : l.notes && !l.addOn ? ` (${l.notes.replace(/\n/g, " · ")})` : ""}`;
}

/**
 * The customer's lines and totals for a document, by its display settings.
 * `totals` are the stored (server-computed) totals; the total itself never
 * changes, only how it is broken down.
 */
export function presentLines(source: SourceLine[], totals: Omit<CustomerTotals, "savingsCents" | "savingsPercent">, settings: DisplaySettings): { lines: CustomerLine[]; totals: CustomerTotals } {
  const out: CustomerLine[] = [];
  let folded = 0; // discount lines folded into their product (positive)
  for (const b of blocks(source)) {
    const head = b.group ? b.lines.find((l) => l.kind === "PRODUCT") : undefined;
    if (!b.group || !head) {
      for (const l of b.lines) out.push(plain(l, settings.showDiscounts && l.configGroup ? original(l) : {}));
      continue;
    }
    const parts = b.lines.filter((l) => l !== head);
    if (!settings.showItemizedPricing) {
      // One package: the whole configuration, one price (any sale or reduction shown only as the struck package price).
      const total = b.lines.reduce((sum, l) => sum + l.lineTotalCents, 0);
      const before = b.lines.filter((l) => l.kind !== "DISCOUNT").reduce((sum, l) => sum + lineTotal({ kind: l.kind, quantity: l.quantity, unitPriceCents: calculated(l) ?? l.unitPriceCents }), 0);
      folded += parts.filter((l) => l.kind === "DISCOUNT").reduce((sum, l) => sum - l.lineTotalCents, 0);
      // Per-piece options are already in the piece's choices; chairs, benches and add-ons are added to the list.
      const listed = (l: SourceLine) => !l.addOn && Boolean(head.notes?.includes(l.description.replace(" — ", ": ")));
      const specs = [head.notes, ...parts.filter((l) => l.kind !== "DISCOUNT" && !listed(l)).map(packageSpec)].filter(Boolean);
      const qty = Math.max(1, head.quantity);
      out.push({
        kind: "PRODUCT",
        description: head.description,
        notes: specs.join("\n") || null,
        quantity: qty,
        unitPriceCents: Math.round(total / qty),
        lineTotalCents: total,
        addOn: null,
        ...(settings.showDiscounts && before > total ? { originalUnitPriceCents: Math.round(before / qty), originalLineTotalCents: before } : {}),
      });
      continue;
    }
    if (!settings.showDiscounts) {
      // Final prices only: the product's sale (and any discount inside it) is part of its price.
      const discount = parts.filter((l) => l.kind === "DISCOUNT").reduce((sum, l) => sum + l.lineTotalCents, 0);
      folded -= discount;
      const total = head.lineTotalCents + discount;
      out.push(plain(head, { unitPriceCents: Math.round(total / Math.max(1, head.quantity)), lineTotalCents: total }));
      for (const l of parts) if (l.kind !== "DISCOUNT") out.push(plain(l, { nested: true }));
      continue;
    }
    out.push(plain(head, original(head)));
    for (const l of parts) out.push(plain(l, { nested: true, ...original(l) }));
  }

  const shown: CustomerTotals = { ...totals, subtotalCents: totals.subtotalCents - folded, discountCents: totals.discountCents - folded };
  if (settings.showDiscounts) {
    const reductions = out.reduce((sum, l) => sum + (l.originalLineTotalCents != null ? l.originalLineTotalCents - l.lineTotalCents : 0), 0);
    const savings = shown.discountCents + reductions;
    const before = shown.subtotalCents + reductions;
    if (savings > 0) {
      shown.savingsCents = savings;
      if (before > 0) shown.savingsPercent = Math.floor((savings * 100) / before);
    }
  }
  return { lines: out, totals: shown };
}

/**
 * Internal (admin only) breakdown of a quote's items: the calculated price,
 * the automatic sale savings kept separate from manual adjustments, the final
 * quoted price and the total savings. Delivery, installation and fees are
 * not part of it.
 */
export interface PricingSummary {
  /** Everything at the pricing engine's prices (lines without one at their own price). */
  calculatedCents: number;
  /** Automatic sale discounts, as calculated. */
  saleSavingsCents: number;
  /** Net manual change: reductions, increases, edited sale amounts and discount lines (positive = cheaper). */
  manualDiscountCents: number;
  /** What the items are quoted at. */
  quotedCents: number;
  /** calculated − quoted (sale + manual). */
  totalSavingsCents: number;
  /** Of the calculated price, to one decimal. */
  savingsPercent: number;
  /** Whether any line's quoted price differs from its calculated price. */
  hasOverrides: boolean;
}

export function pricingSummary(lines: Array<Pick<SourceLine, "kind" | "quantity" | "unitPriceCents" | "pricing">>): PricingSummary {
  let calc = 0;
  let sale = 0;
  let quoted = 0;
  let hasOverrides = false;
  for (const l of lines) {
    if (l.kind === "DELIVERY" || l.kind === "INSTALLATION" || l.kind === "FEE") continue;
    const p = parseLinePricing(l.pricing);
    const unit = l.kind === "DISCOUNT" ? -Math.abs(l.unitPriceCents) : l.unitPriceCents;
    quoted += l.quantity * unit;
    if (p && p.calculatedUnitCents !== unit) hasOverrides = true;
    if (l.kind === "DISCOUNT") {
      if (p?.key === "sale") sale += l.quantity * -p.calculatedUnitCents;
      continue;
    }
    calc += l.quantity * (p ? p.calculatedUnitCents : unit);
  }
  const totalSavings = calc - quoted;
  return {
    calculatedCents: calc,
    saleSavingsCents: sale,
    manualDiscountCents: totalSavings - sale,
    quotedCents: quoted,
    totalSavingsCents: totalSavings,
    savingsPercent: calc > 0 ? Math.round((totalSavings * 1000) / calc) / 10 : 0,
    hasOverrides,
  };
}
