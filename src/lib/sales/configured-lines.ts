import { addOnChoicesText, addOnLineDetails, buildConfigurationSnapshot, snapshotOptionTotal, type AddOnLineDetails, type ConfigurationSnapshot } from "@/lib/pricing/snapshot";
import { priceConfiguration } from "@/lib/pricing/engine";
import type { ConfigurableProduct, ConfigurationSelection } from "@/lib/pricing/types";
import { MAX_UNIT_PRICE_CENTS, lineTotal, type LineKind } from "./totals";

/*
 * Quote lines from a product configuration — shared by the server (saving a
 * quote, website requests) and the admin quote editor's live preview, so
 * both always produce the same lines and totals. Client-safe (no database).
 */

/**
 * What one line of a configured product prices, stored with the line
 * (QuoteLineItem / OrderItem / InvoiceLineItem `pricing`). `unitPriceCents`
 * on the line is what is quoted; `calculatedUnitCents` is the pricing
 * engine's price for the same part when it was priced (the original price).
 * Internal: customers only ever see it struck through, and only when the
 * quote shows discounts.
 */
export interface LinePricing {
  /** "base" (the piece), "sale" (its automatic sale discount), "option:<groupId>" or "addon:<addOnId>". */
  key: string;
  calculatedUnitCents: number;
}

export interface DraftLine {
  kind: LineKind;
  description: string;
  notes: string | null;
  quantity: number;
  unitPriceCents: number;
  taxable: boolean;
  productId: string | null;
  configuration: ConfigurationSnapshot | null;
  /** A configured add-on of the product line above it (e.g. Dining Chairs with their choices). */
  addOn?: AddOnLineDetails | null;
  /** Lines generated from one configured product share this id (see QuoteLineItem.configGroup). */
  configGroup?: string | null;
  pricing?: LinePricing | null;
}

/** Narrow unknown JSON (a line's `pricing` column) to LinePricing, or null. */
export function parseLinePricing(value: unknown): LinePricing | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<LinePricing>;
  return typeof v.key === "string" && typeof v.calculatedUnitCents === "number" && Number.isFinite(v.calculatedUnitCents) ? { key: v.key, calculatedUnitCents: Math.trunc(v.calculatedUnitCents) } : null;
}

/**
 * One independently priced part of a configured product, in quote order:
 * the piece (base price), each per-piece option, the sale discount, each
 * quantity-based option (e.g. chairs) and each add-on.
 */
export interface PriceComponent {
  key: string;
  kind: LineKind;
  description: string;
  notes: string | null;
  /** Units per piece (e.g. 6 chairs per table); the line quantity is this × pieces. */
  perPiece: number;
  /** The pricing engine's unit price (negative for the sale discount). */
  calculatedUnitCents: number;
  addOn?: AddOnLineDetails | null;
  /** A per-piece choice (or the sale) that is no line at $0 — e.g. Shape: Rectangle, unless given a price. */
  lineOnlyWhenPriced: boolean;
  /** The automatic sale discount (separate from any manual discount). */
  sale?: boolean;
}

function saleDescription(s: ConfigurationSnapshot, withPercent: boolean) {
  const pct = withPercent && s.sale?.percent != null ? ` (${s.sale.percent}% off)` : "";
  return `${s.sale?.label || "Sale"}${pct} — ${s.product.name}`;
}

/** Every priced part of a configured product, from its immutable snapshot (never live catalog data). */
export function priceComponents(s: ConfigurationSnapshot): PriceComponent[] {
  const perPiece = s.options.filter((o) => o.quantity == null);
  const counted = s.options.filter((o) => o.quantity != null && o.quantity > 0);
  const regularBase = s.sale?.regularBasePriceCents ?? s.basePriceCents ?? 0;
  const notes = perPiece.map((o) => `${o.groupDisplayName}: ${o.valueDisplayName}${o.customDetails ? ` (${o.customDetails})` : ""}`).join("\n");
  const out: PriceComponent[] = [
    { key: "base", kind: "PRODUCT", description: s.product.name, notes: notes || null, perPiece: 1, calculatedUnitCents: s.basePriceCents == null ? 0 : regularBase, lineOnlyWhenPriced: false },
  ];
  for (const o of perPiece) {
    out.push({ key: `option:${o.groupId}`, kind: "ADDON", description: `${o.groupDisplayName} — ${o.valueDisplayName}`, notes: o.customDetails, perPiece: 1, calculatedUnitCents: snapshotOptionTotal(o), lineOnlyWhenPriced: true });
  }
  if (s.sale && s.sale.savingsCents > 0) {
    out.push({ key: "sale", kind: "DISCOUNT", description: saleDescription(s, true), notes: null, perPiece: 1, calculatedUnitCents: -s.sale.savingsCents, lineOnlyWhenPriced: true, sale: true });
  }
  for (const o of counted) {
    out.push({ key: `option:${o.groupId}`, kind: "ADDON", description: `${o.groupDisplayName} — ${o.valueDisplayName}`, notes: o.customDetails, perPiece: o.quantity!, calculatedUnitCents: o.unitPriceCents ?? o.priceModifierCents, lineOnlyWhenPriced: false });
  }
  for (const a of s.addOns) {
    // Configured add-ons keep every choice (style, wood, finishes…) on their own line, grouped under the piece.
    const details = addOnLineDetails(s, a);
    out.push({ key: `addon:${a.addOnId}`, kind: "ADDON", description: a.name, notes: details ? addOnChoicesText(details.choices) : null, perPiece: a.quantity, calculatedUnitCents: a.unitPriceCents, addOn: details, lineOnlyWhenPriced: false });
  }
  return out;
}

/** The quoted unit price of a component: its override (a discount stays negative) or the calculated price. */
export function quotedUnitCents(c: PriceComponent, overrides: Record<string, number> | null | undefined): number {
  const o = overrides?.[c.key];
  if (o == null) return c.calculatedUnitCents;
  return c.kind === "DISCOUNT" ? -Math.abs(o) : o;
}

/** Overrides reduced to whole cents within limits, for keys this configuration has (unknown keys are dropped). */
export function cleanPriceOverrides(overrides: Record<string, unknown> | null | undefined, components?: PriceComponent[]): Record<string, number> {
  const known = components ? new Set(components.map((c) => c.key)) : null;
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(overrides ?? {})) {
    const n = typeof raw === "number" ? Math.trunc(raw) : NaN;
    if (!Number.isFinite(n) || n < 0 || n > MAX_UNIT_PRICE_CENTS) continue;
    if (known && !known.has(key)) continue;
    out[key] = n;
  }
  return out;
}

/**
 * The price overrides saved with a configured product. Older quotes stored a
 * single per-piece total (`overrideTotalCents`: add-ons kept their prices,
 * the piece took the rest, no sale line) — expressed here as a base price
 * override so reopening it quotes the same amount.
 */
export function savedPriceOverrides(s: ConfigurationSnapshot): Record<string, number> {
  const qp = s.quotePricing;
  const components = priceComponents(s);
  if (qp?.priceOverrides) return cleanPriceOverrides(qp.priceOverrides, components);
  if (qp?.overrideTotalCents == null) return {};
  const perPieceOptions = components.filter((c) => c.lineOnlyWhenPriced && !c.sale).reduce((sum, c) => sum + c.calculatedUnitCents, 0);
  const addOns = components.filter((c) => c.kind === "ADDON" && !c.lineOnlyWhenPriced).reduce((sum, c) => sum + c.calculatedUnitCents * c.perPiece, 0);
  const base = Math.max(0, qp.overrideTotalCents - addOns - perPieceOptions);
  return components.some((c) => c.sale) ? { base, sale: 0 } : { base };
}

/**
 * Quote lines for a configured product: the piece at its REGULAR price with
 * every choice listed, one line per priced per-piece option, a separate
 * sale discount line when a sale applied, one line per quantity-based option
 * (e.g. "Dining Chairs — Cross Back Chair", 4 × $192.50) and one per add-on.
 * Without overrides their total equals the snapshot's total.
 *
 * `overrides` (unit price per component key) replace calculated prices line
 * by line — lower, higher or $0; quantities stay, so a multi-unit line's
 * extended total follows its unit price. Every line records its calculated
 * price (`pricing`) for reference. A per-piece option without a price (and
 * none given) and a sale discount of $0 aren't lines.
 */
export function linesFromSnapshot(s: ConfigurationSnapshot, quantity = 1, configGroup: string | null = null, overrides: Record<string, number> = {}): DraftLine[] {
  const qty = Math.max(1, Math.trunc(quantity));
  const lines: DraftLine[] = [];
  for (const c of priceComponents(s)) {
    const unit = quotedUnitCents(c, overrides);
    // A free choice left free, or a sale taken off, isn't a line (a priced part set to $0 stays, to show the change).
    if (c.lineOnlyWhenPriced && unit === 0 && (c.sale || c.calculatedUnitCents === 0)) continue;
    lines.push({
      kind: c.kind,
      // An edited sale amount no longer matches the advertised percentage.
      description: c.sale && overrides[c.key] != null ? saleDescription(s, false) : c.description,
      notes: c.notes,
      quantity: c.perPiece * qty,
      unitPriceCents: unit,
      taxable: true,
      productId: c.key === "base" ? s.product.id : null,
      configuration: c.key === "base" ? s : null,
      ...(c.addOn ? { addOn: c.addOn } : {}),
      pricing: { key: c.key, calculatedUnitCents: c.calculatedUnitCents },
      ...(configGroup ? { configGroup } : {}),
    });
  }
  return lines;
}

export type ConfiguredLinesResult =
  | {
      ok: true;
      lines: DraftLine[];
      snapshot: ConfigurationSnapshot;
      /** Per piece, from the pricing engine (the product page's price). */
      calculatedTotalCents: number | null;
      /** Per piece, what the quote charges (with any overrides). */
      quotedTotalCents: number | null;
    }
  | { ok: false; errors: Record<string, string>; message: string };

/**
 * Price a configured catalog product for a quote with the SAME engine as the
 * product page (priceConfiguration: options, conditional prices, add-ons,
 * the active sale on the core price only) and turn it into quote lines, all
 * sharing `configGroup`.
 *
 * `priceOverrides` (unit price per component key) replace calculated prices
 * line by line; the calculated prices stay on every line and the overrides
 * on the snapshot (quotePricing) for reference.
 */
export function configuredProductLines(
  product: ConfigurableProduct,
  selection: ConfigurationSelection,
  opts: { quantity: number; priceOverrides?: Record<string, number> | null; configGroup: string; now?: Date },
): ConfiguredLinesResult {
  const pricing = priceConfiguration(product, selection);
  if (!pricing.valid) {
    const message = Object.values(pricing.errors)[0] ?? "Please complete the configuration.";
    return { ok: false, errors: pricing.errors, message };
  }
  const qty = Math.max(1, Math.trunc(opts.quantity) || 1);
  const built = buildConfigurationSnapshot(product, selection, pricing, { priceShownToCustomer: true, now: opts.now });
  const priceOverrides = cleanPriceOverrides(opts.priceOverrides, priceComponents(built));
  const snapshot: ConfigurationSnapshot = { ...built, quotePricing: { calculatedTotalCents: pricing.totalCents, priceOverrides } };
  const lines = linesFromSnapshot(snapshot, qty, opts.configGroup, priceOverrides);
  const quoted = lines.reduce((sum, l) => sum + lineTotal(l), 0);
  return { ok: true, lines, snapshot, calculatedTotalCents: pricing.totalCents, quotedTotalCents: pricing.totalCents == null ? null : Math.round(quoted / qty) };
}

/** A configured product's snapshot with new overrides recorded (its calculated prices unchanged). */
export function withPriceOverrides(s: ConfigurationSnapshot, priceOverrides: Record<string, number>): ConfigurationSnapshot {
  return { ...s, quotePricing: { calculatedTotalCents: s.quotePricing?.calculatedTotalCents ?? s.totalCents, priceOverrides } };
}

export function samePriceOverrides(a: Record<string, number>, b: Record<string, number>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
}
