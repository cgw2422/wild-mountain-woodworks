"use client";

import { useMemo, useState } from "react";
import type { ActionResult } from "@/lib/admin/types";
import { formatCents, parseDollarsToCents } from "@/lib/money";
import { computeTotals, lineTotal, parsePercentToBps, type DepositType } from "@/lib/sales/totals";
import { priceComponents } from "@/lib/sales/configured-lines";
import { presentLines, pricingSummary, type SourceLine } from "@/lib/sales/presentation";
import { ActionForm, Dialog, SubmitButton } from "@/components/admin/forms";
import { Card, adminButton } from "@/components/admin/ui";
import { LinesTable, TotalsBlock } from "@/components/documents/parts";
import { cn } from "@/lib/cn";
import { LineItemsEditor, blankLine, configLines, lineIssues, linePriceCents, lineQuantity, previewLines, withOverrides, type EditableLine, type LineConfig } from "./LineItemsEditor";
import { ProductConfigurator, type ConfiguratorResult } from "./ProductConfigurator";
import type { ConfigurationSelection } from "@/lib/pricing/types";
import type { ConfigurationSnapshot } from "@/lib/pricing/snapshot";

type Configuring = {
  /** The line being configured; null = adding a new configured product. */
  key: string | null;
  productId: string;
  name: string;
  initial: { selection: ConfigurationSelection | null; quantity: number };
  legacy: boolean;
};

/**
 * Price changes that survive a reconfiguration: those of parts that are
 * still there and still the same choice (a new wood or chair style starts
 * at its calculated price).
 */
function carriedOverrides(before: LineConfig | null | undefined, after: ConfigurationSnapshot): Record<string, number> {
  if (!before) return {};
  const old = new Map(priceComponents(before.snapshot).map((c) => [c.key, c.description]));
  const kept: Record<string, number> = {};
  for (const c of priceComponents(after)) {
    const o = before.priceOverrides[c.key];
    if (o != null && old.get(c.key) === c.description) kept[c.key] = o;
  }
  return kept;
}

/** The editor's lines as the customer document will receive them (a configured product's lines share its key as group). */
function previewSource(lines: EditableLine[]): SourceLine[] {
  return lines.flatMap((l): SourceLine[] => {
    if (l.config) {
      return l.config.lines.map((x) => ({
        kind: x.kind,
        description: x.kind === "PRODUCT" ? l.description : x.description,
        notes: x.notes,
        quantity: x.quantity,
        unitPriceCents: x.unitPriceCents,
        lineTotalCents: lineTotal(x),
        addOn: x.addOn ? { name: x.addOn.name, forProduct: x.addOn.parentProduct.name, choices: x.addOn.choices.map((c) => ({ label: c.label, value: c.value })) } : null,
        configGroup: l.key,
        pricing: x.pricing ?? null,
      }));
    }
    const quantity = lineQuantity(l) || 0;
    const unitPriceCents = linePriceCents(l) || 0;
    return [{ kind: l.kind, description: l.description, notes: l.notes.trim() || null, quantity, unitPriceCents, lineTotalCents: lineTotal({ kind: l.kind, quantity, unitPriceCents }), addOn: null }];
  });
}

export interface QuoteEditorValues {
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  customerAddress: string;
  customerNotes: string;
  terms: string;
  expiresOn: string;
  leadTime: string;
  estimatedCompletion: string;
  deliveryDetails: string;
  depositType: DepositType;
  depositPercent: string;
  depositAmount: string;
  tax: string;
  /** Customer-facing display settings (admins always see every price). */
  showDiscounts: boolean;
  showItemizedPricing: boolean;
  lines: EditableLine[];
}

const input = "block w-full rounded border border-neutral-300 bg-white px-3 text-sm focus:border-neutral-900 focus:outline-none focus:ring-1 focus:ring-neutral-900";

function Labeled({ label, htmlFor, help, children, className }: { label: string; htmlFor: string; help?: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <label htmlFor={htmlFor} className="mb-1.5 block text-sm font-medium text-neutral-800">
        {label}
      </label>
      {children}
      {help ? <p className="mt-1 text-xs text-neutral-500">{help}</p> : null}
    </div>
  );
}

/**
 * The quote editor for the current DRAFT revision. Everything here is
 * customer-facing except where noted; internal notes live in the Notes panel.
 * Totals are previewed live and recomputed on the server when saved.
 */
export function QuoteEditor({
  action,
  initial,
  products,
  taxEnabled,
  version,
}: {
  action: (fd: FormData) => Promise<ActionResult>;
  /** Changes whenever the saved revision changes (e.g. after Save). */
  version: string;
  initial: QuoteEditorValues;
  products: Array<{ id: string; name: string; basePriceCents: number | null }>;
  taxEnabled: boolean;
}) {
  const [v, setV] = useState(initial);
  // After a save the server re-creates the lines (new ids; configured products re-priced and now unchanged):
  // reload them from the saved revision so later saves refer to the right lines and nothing is re-priced again.
  const [shownVersion, setShownVersion] = useState(version);
  if (version !== shownVersion) {
    setShownVersion(version);
    setV(initial);
  }
  const set = <K extends keyof QuoteEditorValues>(k: K, value: QuoteEditorValues[K]) => setV((s) => ({ ...s, [k]: value }));
  const [addProduct, setAddProduct] = useState("");
  const [configuring, setConfiguring] = useState<Configuring | null>(null);
  const issues = lineIssues(v.lines);

  function openConfigurator(l: EditableLine) {
    const productId = l.config?.productId ?? l.productId;
    if (!productId) return;
    setConfiguring({
      key: l.key,
      productId,
      name: l.description || products.find((p) => p.id === productId)?.name || "Product",
      initial: { selection: l.config ? l.config.selection : (l.legacySelection ?? null), quantity: lineQuantity(l) || 1 },
      legacy: !l.config && Boolean(l.legacySelection),
    });
  }

  function applyConfiguration(c: Configuring, r: ConfiguratorResult) {
    const priceOverrides = carriedOverrides(c.key == null ? null : v.lines.find((l) => l.key === c.key)?.config, r.snapshot);
    const config: LineConfig = {
      productId: c.productId,
      selection: r.selection,
      snapshot: r.snapshot,
      priceOverrides,
      changed: true,
      lines: configLines(r.snapshot, r.quantity, priceOverrides),
    };
    if (c.key == null) {
      set("lines", [...v.lines, blankLine("PRODUCT", { description: c.name, productId: c.productId, quantity: String(r.quantity), price: "0", config })]);
    } else {
      set(
        "lines",
        v.lines.map((l) => (l.key === c.key ? { ...l, kind: "PRODUCT", productId: c.productId, quantity: String(r.quantity), config, legacySelection: null, notes: "" } : l)),
      );
    }
    setConfiguring(null);
  }

  const anyOverrides = v.lines.some((l) => l.config && Object.keys(l.config.priceOverrides).length > 0);
  const summary = useMemo(() => pricingSummary(v.lines.flatMap(previewLines)), [v.lines]);

  const preview = useMemo(() => {
    const lines = v.lines.flatMap(previewLines);
    const bps = parsePercentToBps(v.depositPercent);
    const amount = parseDollarsToCents(v.depositAmount);
    const tax = taxEnabled ? parseDollarsToCents(v.tax) : 0;
    return computeTotals(lines, { depositType: v.depositType, depositPercentBps: Number.isFinite(bps) ? bps : 0, depositAmountCents: amount && !Number.isNaN(amount) ? amount : 0 }, tax && !Number.isNaN(tax) ? tax : 0);
  }, [v.lines, v.depositType, v.depositPercent, v.depositAmount, v.tax, taxEnabled]);

  const payload = JSON.stringify({
    customerName: v.customerName,
    customerEmail: v.customerEmail,
    customerPhone: v.customerPhone,
    customerAddress: v.customerAddress,
    customerNotes: v.customerNotes,
    terms: v.terms,
    expiresOn: v.expiresOn,
    leadTime: v.leadTime,
    estimatedCompletion: v.estimatedCompletion,
    deliveryDetails: v.deliveryDetails,
    depositType: v.depositType,
    depositPercent: v.depositPercent,
    depositAmountCents: v.depositType === "FIXED_AMOUNT" ? parseDollarsToCents(v.depositAmount) : null,
    taxCents: taxEnabled ? (parseDollarsToCents(v.tax) ?? 0) : 0,
    showDiscounts: v.showDiscounts,
    showItemizedPricing: v.showItemizedPricing,
    lines: v.lines.map((l) => ({
      sourceId: l.sourceId,
      kind: l.kind,
      description: l.description,
      notes: l.notes,
      quantity: lineQuantity(l),
      unitPriceCents: l.config ? 0 : linePriceCents(l),
      taxable: l.taxable,
      productId: l.config?.productId ?? l.productId,
      // Configured products send their choices only; the server prices them with the catalog engine.
      configured: l.config ? { selection: l.config.selection, priceOverrides: l.config.priceOverrides, changed: l.config.changed } : null,
    })),
  });
  const money = (c: number) => (c < 0 ? `−${formatCents(-c, { showZeroCents: true })}` : formatCents(c, { showZeroCents: true }));

  return (
    <ActionForm action={action} className="space-y-6" successMessage="Draft saved.">
      <input type="hidden" name="payload" value={payload} />

      <Card
        title="Line items"
        description="Add catalog products with “Configure product” — options, add-ons and prices come from the catalog exactly as on the website. Every part's price can then be adjusted on its own (the calculated price stays for reference). Delivery, installation, discounts and fees are lines too."
        actions={
          <button type="button" className={adminButton.secondary} disabled={!anyOverrides} onClick={() => set("lines", v.lines.map((l) => withOverrides(l, {})))}>
            Reset all prices
          </button>
        }
      >
        <LineItemsEditor lines={v.lines} onChange={(lines) => set("lines", lines)} showTaxable={taxEnabled} issues={issues} onConfigure={openConfigurator} />
        <div className="mt-4 flex flex-wrap items-end gap-2">
          <button type="button" className={adminButton.secondary} onClick={() => set("lines", [...v.lines, blankLine("CUSTOM")])}>
            + Custom line
          </button>
          <button type="button" className={adminButton.secondary} onClick={() => set("lines", [...v.lines, blankLine("DELIVERY", { description: "Delivery" })])}>
            + Delivery
          </button>
          <button type="button" className={adminButton.secondary} onClick={() => set("lines", [...v.lines, blankLine("DISCOUNT", { description: "Discount" })])}>
            + Discount
          </button>
          <button type="button" className={adminButton.secondary} onClick={() => set("lines", [...v.lines, blankLine("INSTALLATION", { description: "Installation" })])}>
            + Installation
          </button>
          <div className="flex items-end gap-2">
            <label className="sr-only" htmlFor="add-product">
              Add a catalog product
            </label>
            <select id="add-product" value={addProduct} onChange={(e) => setAddProduct(e.target.value)} className={cn(input, "h-9 max-w-[14rem]")}>
              <option value="">Add a catalog product…</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={adminButton.primary}
              disabled={!addProduct}
              onClick={() => {
                const p = products.find((x) => x.id === addProduct);
                if (!p) return;
                setConfiguring({ key: null, productId: p.id, name: p.name, initial: { selection: null, quantity: 1 }, legacy: false });
                setAddProduct("");
              }}
            >
              Configure product
            </button>
          </div>
        </div>

        <div className="mt-6 grid gap-6 md:grid-cols-2">
        <div className="rounded-md border border-neutral-200 bg-neutral-50 p-3 text-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Pricing summary — internal</p>
          <dl className="mt-2 space-y-1" aria-live="polite">
            <div className="flex justify-between gap-3">
              <dt className="text-neutral-600">Calculated price</dt>
              <dd className="tabular-nums">{money(summary.calculatedCents)}</dd>
            </div>
            {summary.saleSavingsCents ? (
              <div className="flex justify-between gap-3">
                <dt className="text-neutral-600">Automatic sale savings</dt>
                <dd className="tabular-nums text-emerald-700">{money(-summary.saleSavingsCents)}</dd>
              </div>
            ) : null}
            {summary.manualDiscountCents ? (
              <div className="flex justify-between gap-3">
                <dt className="text-neutral-600">{summary.manualDiscountCents > 0 ? "Manual discounts" : "Manual increases"}</dt>
                <dd className={cn("tabular-nums", summary.manualDiscountCents > 0 ? "text-emerald-700" : "text-amber-800")}>{money(-summary.manualDiscountCents)}</dd>
              </div>
            ) : null}
            <div className="flex justify-between gap-3 border-t border-neutral-200 pt-1 font-semibold">
              <dt>Quoted price</dt>
              <dd className="tabular-nums">{money(summary.quotedCents)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-neutral-600">Total savings</dt>
              <dd className="tabular-nums">
                {money(summary.totalSavingsCents)}
                {summary.calculatedCents > 0 ? <span className="ml-1 text-xs text-neutral-500">({summary.savingsPercent}%)</span> : null}
              </dd>
            </div>
          </dl>
          <p className="mt-2 text-xs text-neutral-500">Items only (delivery, installation and fees aren&apos;t included). Customers see these figures only as the settings below allow.</p>
        </div>
        <dl className="w-full max-w-sm space-y-1.5 justify-self-end text-sm" aria-live="polite">
          {[
            ["Subtotal", preview.subtotalCents],
            ["Discounts", -preview.discountCents],
            ["Delivery", preview.deliveryCents],
            ["Other charges", preview.otherChargesCents],
            ...(taxEnabled ? [["Tax", preview.taxCents] as [string, number]] : []),
          ].map(([label, c]) => (
            <div key={label as string} className="flex justify-between">
              <dt className="text-neutral-600">{label}</dt>
              <dd className="tabular-nums">{money(c as number)}</dd>
            </div>
          ))}
          <div className="flex justify-between border-t border-neutral-300 pt-2 text-base font-semibold">
            <dt>Total</dt>
            <dd className="tabular-nums">{money(preview.totalCents)}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-neutral-600">Deposit</dt>
            <dd className="tabular-nums">{money(preview.depositCents)}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-neutral-600">Balance</dt>
            <dd className="tabular-nums">{money(preview.balanceCents)}</dd>
          </div>
        </dl>
        </div>
        {preview.totalCents < 0 ? <p className="mt-2 text-right text-sm font-medium text-red-600">Discounts are larger than the total.</p> : null}
      </Card>

      <Card title="What the customer sees" description="How prices appear on the customer's quote page, its printed / PDF copy, and the order and invoice that follow. You always see every price here.">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:gap-6">
          <label className="flex min-h-11 items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 h-4 w-4" checked={v.showDiscounts} onChange={(e) => set("showDiscounts", e.target.checked)} />
            <span>
              <span className="font-medium text-neutral-900">Show original prices and discounts</span>
              <span className="block text-xs text-neutral-500">Original prices struck through, the adjusted prices and the total savings. Off: final prices only, with no mention of discounts or savings.</span>
            </span>
          </label>
          <label className="flex min-h-11 items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 h-4 w-4" checked={v.showItemizedPricing} onChange={(e) => set("showItemizedPricing", e.target.checked)} />
            <span>
              <span className="font-medium text-neutral-900">Show itemized pricing</span>
              <span className="block text-xs text-neutral-500">Each part&apos;s price. Off: each configured product shows its full configuration and one package price.</span>
            </span>
          </label>
        </div>
        <CustomerPreview lines={v.lines} totals={preview} showDiscounts={v.showDiscounts} showItemizedPricing={v.showItemizedPricing} depositLabel={v.depositType === "NONE" ? null : "Deposit"} />
      </Card>

      <Dialog open={configuring != null} onClose={() => setConfiguring(null)} title={configuring ? `Configure — ${configuring.name}` : "Configure product"} size="xl">
        {configuring ? (
          <ProductConfigurator
            key={`${configuring.key ?? "new"}-${configuring.productId}`}
            productId={configuring.productId}
            initial={configuring.initial}
            replacingLegacy={configuring.legacy}
            onApply={(r) => applyConfiguration(configuring, r)}
            onCancel={() => setConfiguring(null)}
          />
        ) : null}
      </Dialog>

      <Card title="Deposit, dates and delivery">
        <div className="grid gap-4 md:grid-cols-3">
          <Labeled label="Deposit" htmlFor="q-deposit-type">
            <select id="q-deposit-type" value={v.depositType} onChange={(e) => set("depositType", e.target.value as DepositType)} className={cn(input, "h-10")}>
              <option value="PERCENTAGE">Percentage of total</option>
              <option value="FIXED_AMOUNT">Fixed amount</option>
              <option value="NONE">No deposit</option>
            </select>
          </Labeled>
          {v.depositType === "PERCENTAGE" ? (
            <Labeled label="Deposit %" htmlFor="q-deposit-pct" help="e.g. 50 or 33.33">
              <input id="q-deposit-pct" name="depositPercent" inputMode="decimal" value={v.depositPercent} onChange={(e) => set("depositPercent", e.target.value)} className={cn(input, "h-10")} />
            </Labeled>
          ) : null}
          {v.depositType === "FIXED_AMOUNT" ? (
            <Labeled label="Deposit amount ($)" htmlFor="q-deposit-amt" help="Never more than the total.">
              <input id="q-deposit-amt" name="depositAmount" inputMode="decimal" value={v.depositAmount} onChange={(e) => set("depositAmount", e.target.value)} className={cn(input, "h-10")} />
            </Labeled>
          ) : null}
          {taxEnabled ? (
            <Labeled label="Tax ($)" htmlFor="q-tax" help="Entered manually until tax rules are configured.">
              <input id="q-tax" inputMode="decimal" value={v.tax} onChange={(e) => set("tax", e.target.value)} className={cn(input, "h-10")} />
            </Labeled>
          ) : null}
        </div>
        <div className="mt-4 grid gap-4 md:grid-cols-3">
          <Labeled label="Valid through" htmlFor="q-expires" help="Blank = the default from Settings when sent.">
            <input id="q-expires" name="expiresOn" type="date" value={v.expiresOn} onChange={(e) => set("expiresOn", e.target.value)} className={cn(input, "h-10")} />
          </Labeled>
          <Labeled label="Lead time" htmlFor="q-lead">
            <input id="q-lead" value={v.leadTime} maxLength={120} placeholder="e.g. 8–10 weeks" onChange={(e) => set("leadTime", e.target.value)} className={cn(input, "h-10")} />
          </Labeled>
          <Labeled label="Estimated completion" htmlFor="q-completion">
            <input id="q-completion" value={v.estimatedCompletion} maxLength={120} placeholder="e.g. Early March" onChange={(e) => set("estimatedCompletion", e.target.value)} className={cn(input, "h-10")} />
          </Labeled>
        </div>
        <Labeled label="Delivery details" htmlFor="q-delivery" className="mt-4">
          <textarea id="q-delivery" rows={2} maxLength={1000} value={v.deliveryDetails} onChange={(e) => set("deliveryDetails", e.target.value)} className={cn(input, "py-2")} />
        </Labeled>
      </Card>

      <Card title="Customer" description="As shown on this revision.">
        <div className="grid gap-4 md:grid-cols-2">
          <Labeled label="Name" htmlFor="q-name">
            <input id="q-name" name="customerName" value={v.customerName} maxLength={120} onChange={(e) => set("customerName", e.target.value)} className={cn(input, "h-10")} />
          </Labeled>
          <Labeled label="Email" htmlFor="q-email">
            <input id="q-email" name="customerEmail" type="email" value={v.customerEmail} maxLength={254} onChange={(e) => set("customerEmail", e.target.value)} className={cn(input, "h-10")} />
          </Labeled>
          <Labeled label="Phone" htmlFor="q-phone">
            <input id="q-phone" name="customerPhone" value={v.customerPhone} maxLength={30} onChange={(e) => set("customerPhone", e.target.value)} className={cn(input, "h-10")} />
          </Labeled>
          <Labeled label="Delivery address" htmlFor="q-address">
            <input id="q-address" name="customerAddress" value={v.customerAddress} maxLength={300} onChange={(e) => set("customerAddress", e.target.value)} className={cn(input, "h-10")} />
          </Labeled>
        </div>
      </Card>

      <Card title="Customer-facing notes and terms" description="Visible to the customer. Use the internal Notes panel for anything private.">
        <Labeled label="Notes to the customer" htmlFor="q-notes">
          <textarea id="q-notes" name="customerNotes" rows={4} maxLength={5000} value={v.customerNotes} onChange={(e) => set("customerNotes", e.target.value)} className={cn(input, "py-2")} />
        </Labeled>
        <Labeled label="Terms" htmlFor="q-terms" className="mt-4" help="Starts from the default terms in Settings.">
          <textarea id="q-terms" name="terms" rows={7} maxLength={20000} value={v.terms} onChange={(e) => set("terms", e.target.value)} className={cn(input, "py-2")} />
        </Labeled>
      </Card>

      <div className="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center justify-between gap-3 border-t border-neutral-200 bg-white/95 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-md sm:border">
        <p className="text-sm text-neutral-600">
          Total <strong className="tabular-nums text-neutral-900">{money(preview.totalCents)}</strong>
          {Object.keys(issues).length ? <span className="ml-2 text-red-600">· {Object.keys(issues).length} line(s) need attention</span> : null}
        </p>
        <SubmitButton>Save draft</SubmitButton>
      </div>
    </ActionForm>
  );
}

/** Live preview of the customer's quote (lines and totals) with the same presentation the customer page uses. */
function CustomerPreview({
  lines,
  totals,
  showDiscounts,
  showItemizedPricing,
  depositLabel,
}: {
  lines: EditableLine[];
  totals: ReturnType<typeof computeTotals>;
  showDiscounts: boolean;
  showItemizedPricing: boolean;
  depositLabel: string | null;
}) {
  const shown = useMemo(() => presentLines(previewSource(lines), totals, { showDiscounts, showItemizedPricing }), [lines, totals, showDiscounts, showItemizedPricing]);
  return (
    <div className="mt-5 overflow-hidden rounded-md border border-neutral-300">
      <p className="border-b border-neutral-200 bg-neutral-100 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-neutral-600">Customer preview (unsaved changes included)</p>
      <div className="bg-paper p-4 font-sans text-charcoal sm:p-6" data-testid="customer-preview">
        {shown.lines.length ? <LinesTable lines={shown.lines} /> : <p className="text-sm text-muted">No lines yet.</p>}
        <TotalsBlock totals={shown.totals} extra={depositLabel && totals.depositCents > 0 ? [{ label: depositLabel, cents: totals.depositCents }, { label: "Balance", cents: totals.balanceCents }] : []} />
      </div>
    </div>
  );
}
