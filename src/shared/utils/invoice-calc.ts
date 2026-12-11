// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Invoice Calculation (single source of truth)
//
// These formulas were previously hand-duplicated in InvoiceFormPage.tsx and
// invoice.service.ts. The two copies drifted, so the total shown on screen was
// not the total that got saved. Both sides now call this module.
//
// Conventions fixed here:
//  - Header figures are built by SUMMING the lines, never recomputed from gross,
//    so `header.net` can never disagree with the sum of its lines.
//  - Per-line discount is part of the taxable value (it used to be dropped from
//    the header, over-billing the customer).
//  - Money is rounded to 2 dp at each step so the JS result matches what MySQL
//    stores in Decimal(18,2); the invoice net is then rounded per currency.
//  - GST is charged on the post-discount, post-add/less line value.
// ═══════════════════════════════════════════════════════════════

export type CalcCurrency = 'INR' | 'USD';

export interface InvoiceLineInput {
  carats?: number | string | null;
  pieces?: number | string | null;
  isPiecesUncounted?: boolean;
  rate?: number | string | null;
  discountPct?: number | string | null;
  /** Resolved by the caller: backend from the Quality GST history, UI from the quality list. */
  gstPct?: number | string | null;
}

export interface InvoiceCalcContext {
  addPct?: number | string | null;
  lessPct?: number | string | null;
  /** true → CGST+SGST, false → IGST. */
  isSameState: boolean;
  currency: CalcCurrency;
  /** Always > 0; callers normalise before passing. */
  exchangeRate: number;
  /** Sum of extra charges, already expressed in `currency`. */
  extraChargesTotal?: number;
  /** true for purchase invoices (where TDS applies), false for sales (where TCS applies) */
  isPurchase?: boolean;
  tdsApplicable?: boolean;
  tdsRate?: number | string | null;
  tcsApplicable?: boolean;
  tcsRate?: number | string | null;
}

export interface LineTotals {
  carats: number;
  pieces: number;
  rate: number;
  gross: number;
  discount: number;
  addAmount: number;
  lessAmount: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  net: number;
}

export interface InvoiceTotals {
  lines: LineTotals[];
  totalCarats: number;
  totalPieces: number;
  totalGrossAmount: number;
  /** Per-line discount + the "less" reduction, matching what the header stores. */
  totalDiscount: number;
  /** Σ line gross (goods only, before discount / add / less). */
  goodsGross: number;
  /** Σ per-line discount. */
  lineDiscount: number;
  /** Add % amount on goods + extra charges. */
  addAmount: number;
  /** Less % amount on goods + extra charges. */
  lessAmount: number;
  extraCharges: number;
  taxableTotal: number;
  totalCgst: number;
  totalSgst: number;
  totalIgst: number;
  taxTotal: number;
  totalTds: number;
  totalTcs: number;
  rawNet: number;
  roundOff: number;
  netAmount: number;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Round to paise/cents. The epsilon nudge keeps values like 1.005 from rounding down. */
export const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;

/**
 * Round an invoice total for its currency. Indian GST invoices are rounded to
 * the whole rupee; a foreign-currency invoice must keep its cents — rounding a
 * USD invoice to whole dollars used to dump up to $0.50 into Round-off.
 */
export const roundNet = (v: number, currency: CalcCurrency): number =>
  currency === 'INR' ? Math.round(v) : round2(v);

/** Convert between the two supported currencies. */
export function convertAmount(
  amount: number,
  from: CalcCurrency,
  to: CalcCurrency,
  exchangeRate: number,
): number {
  const rate = exchangeRate > 0 ? exchangeRate : 1;
  if (from === to) return round2(amount);
  return from === 'USD' ? round2(amount * rate) : round2(amount / rate);
}

/**
 * The "other currency" figure stored alongside every amount:
 * a USD document stores its INR equivalent, an INR document its USD equivalent.
 */
export function altAmount(amount: number, currency: CalcCurrency, exchangeRate: number): number {
  const rate = exchangeRate > 0 ? exchangeRate : 1;
  return currency === 'USD' ? round2(amount * rate) : round2(amount / rate);
}

export function computeLineTotals(line: InvoiceLineInput, ctx: InvoiceCalcContext): LineTotals {
  const carats = num(line.carats);
  const rate = num(line.rate);
  const pieces =
    line.isPiecesUncounted || line.pieces === null || line.pieces === undefined || line.pieces === ''
      ? 0
      : num(line.pieces);

  const addPct = num(ctx.addPct);
  const lessPct = num(ctx.lessPct);
  // Clamped: a discount outside 0-100% flips the taxable value negative and
  // the ledger then carries a negative tax leg.
  const discountPct = Math.min(100, Math.max(0, num(line.discountPct)));
  const gstPct = num(line.gstPct);

  const gross = round2(carats * rate);
  const discount = round2((gross * discountPct) / 100);
  const addAmount = round2((gross * addPct) / 100);
  const lessAmount = round2((gross * lessPct) / 100);
  const taxable = round2(gross + addAmount - lessAmount - discount);

  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  if (ctx.isSameState) {
    cgst = round2((taxable * (gstPct / 2)) / 100);
    sgst = round2((taxable * (gstPct / 2)) / 100);
  } else {
    igst = round2((taxable * gstPct) / 100);
  }

  return {
    carats,
    pieces,
    rate,
    gross,
    discount,
    addAmount,
    lessAmount,
    taxable,
    cgst,
    sgst,
    igst,
    net: round2(taxable + cgst + sgst + igst),
  };
}

export function computeInvoiceTotals(
  items: InvoiceLineInput[],
  ctx: InvoiceCalcContext,
): InvoiceTotals {
  const lines = items.map((item) => computeLineTotals(item, ctx));

  const sum = (pick: (l: LineTotals) => number) => round2(lines.reduce((acc, l) => acc + pick(l), 0));

  const addPct = num(ctx.addPct);
  const lessPct = num(ctx.lessPct);
  const extraCharges = round2(num(ctx.extraChargesTotal));

  // Extra charges receive the same add/less treatment as goods but are not
  // taxed — preserving existing behaviour. They are folded in here rather than
  // into the lines so that taxableTotal stays equal to Σ line taxable + extras.
  // The add/less amounts are rounded on their own so the printed breakdown
  // (gross − discount + extras + add − less = taxable) adds up to the paisa.
  const extrasAdd = round2((extraCharges * addPct) / 100);
  const extrasLess = round2((extraCharges * lessPct) / 100);
  const extrasAdjusted = round2(extraCharges + extrasAdd - extrasLess);

  const taxableTotal = round2(sum((l) => l.taxable) + extrasAdjusted);
  const totalCgst = sum((l) => l.cgst);
  const totalSgst = sum((l) => l.sgst);
  const totalIgst = sum((l) => l.igst);
  const taxTotal = round2(totalCgst + totalSgst + totalIgst);

  const isPurchase = Boolean(ctx.isPurchase);
  const tdsApplicable = Boolean(ctx.tdsApplicable);
  const tdsRate = num(ctx.tdsRate);
  const tcsApplicable = Boolean(ctx.tcsApplicable);
  const tcsRate = num(ctx.tcsRate);

  const totalTds = isPurchase && tdsApplicable && tdsRate > 0 ? round2((taxableTotal * tdsRate) / 100) : 0;
  const totalTcs = !isPurchase && tcsApplicable && tcsRate > 0 ? round2(((taxableTotal + taxTotal) * tcsRate) / 100) : 0;

  const rawNet = isPurchase
    ? round2(taxableTotal + taxTotal - totalTds)
    : round2(taxableTotal + taxTotal + totalTcs);
  const netAmount = roundNet(rawNet, ctx.currency);

  return {
    lines,
    totalCarats: round2(lines.reduce((acc, l) => acc + l.carats, 0)),
    totalPieces: lines.reduce((acc, l) => acc + l.pieces, 0),
    totalGrossAmount: round2(sum((l) => l.gross) + extraCharges),
    totalDiscount: round2(sum((l) => l.discount) + sum((l) => l.lessAmount)),
    goodsGross: sum((l) => l.gross),
    lineDiscount: sum((l) => l.discount),
    addAmount: round2(sum((l) => l.addAmount) + extrasAdd),
    lessAmount: round2(sum((l) => l.lessAmount) + extrasLess),
    extraCharges,
    taxableTotal,
    totalCgst,
    totalSgst,
    totalIgst,
    taxTotal,
    totalTds,
    totalTcs,
    rawNet,
    roundOff: round2(netAmount - rawNet),
    netAmount,
  };
}

/**
 * Determine whether a transaction is intra-state (CGST+SGST) or inter-state (IGST).
 * If state codes cannot be resolved, falls back to intra-state (true).
 */
export function resolveIsSameState(
  companyStateCode: string | null | undefined,
  partyStateCode: string | null | undefined,
  placeOfSupply?: string | null,
): boolean {
  if (!companyStateCode) return true;
  const supplyState = partyStateCode || placeOfSupply;
  if (!supplyState) return true;
  return companyStateCode === supplyState;
}

/**
 * Pick the GST rate in force on `onDate` from a quality's rate history.
 * Falls back to the earliest record so a back-dated invoice still gets a rate.
 */
export function resolveGstPct(
  history: Array<{ applyDate: Date | string; gstPct: unknown }> | undefined | null,
  onDate: Date,
): number {
  if (!history || history.length === 0) return 0;
  const sorted = [...history].sort(
    (a, b) => new Date(a.applyDate).getTime() - new Date(b.applyDate).getTime(),
  );
  let applicable = sorted[0];
  for (const entry of sorted) {
    if (new Date(entry.applyDate).getTime() <= onDate.getTime()) applicable = entry;
  }
  return num(applicable.gstPct);
}

/**
 * The GST rate of a quality on a given date. The rate lives in the quality's
 * GST history (the top-level `gstPct` may be absent or null — QLT-02), so the
 * history is read first and a top-level figure is used only when there is no
 * history at all. The invoice form and the invoice service both call this, so
 * the tax shown while typing is the tax that gets saved (INV-01).
 */
export function effectiveGstPct(
  quality:
    | {
        gstPct?: unknown;
        gstHistory?: Array<{ applyDate: Date | string; gstPct: unknown }> | null;
      }
    | null
    | undefined,
  onDate: Date,
): number {
  if (!quality) return 0;
  if (quality.gstHistory && quality.gstHistory.length > 0) {
    return resolveGstPct(quality.gstHistory, onDate);
  }
  return num(quality.gstPct);
}

// ─── Tax regime (intra / inter-state, export, unregistered supplier) ─────────

export type TaxRegime =
  | 'INTRA_STATE'
  | 'INTER_STATE'
  | 'EXPORT'
  | 'SEZ'
  | 'IMPORT'
  | 'UNREGISTERED_SUPPLIER'
  | 'NO_GST';

export interface TaxPartyInfo {
  stateCode?: string | null;
  gstinNumber?: string | null;
  country?: string | null;
  gstRegType?: string | null;
}

export interface TaxCompanyInfo {
  stateCode?: string | null;
  gstinNumber?: string | null;
  gstEnabled?: boolean | null;
}

export interface TaxRegimeResult {
  regime: TaxRegime;
  /** true → CGST+SGST, false → IGST. */
  isSameState: boolean;
  /** false → no GST is charged on this document at all. */
  chargeGst: boolean;
  /** Two-digit GST state code of the place of supply ('96' = outside India). */
  placeOfSupply: string | null;
  label: string;
}

/** GST state code for supplies outside India. */
export const FOREIGN_STATE_CODE = '96';

/** The state code embedded in a GSTIN (its first two digits), or null. */
export function gstinStateCode(gstin: string | null | undefined): string | null {
  const g = String(gstin ?? '').trim();
  return /^\d{2}[A-Z0-9]{13}$/i.test(g) ? g.slice(0, 2) : null;
}

function isForeignParty(party: TaxPartyInfo): boolean {
  if (String(party.stateCode ?? '').trim() === FOREIGN_STATE_CODE) return true;
  const country = String(party.country ?? '').trim().toLowerCase();
  if (!country) return false;
  return !['india', 'in', 'ind', 'bharat'].includes(country);
}

/**
 * Decide how GST applies to one document. Shared by the invoice form and the
 * invoice service so both always agree.
 *
 *  - The party's state is taken from its GSTIN first and the State field only
 *    as a fallback (INV-04: a GSTIN starting 27 with State 24 is Maharashtra).
 *  - A party outside India: a sale is an export (zero-rated; GST only when
 *    `exportWithIgst` — export on payment of IGST — is chosen, otherwise under
 *    LUT), a purchase is an import (IGST is paid at customs, not on the bill).
 *  - A sale to an SEZ unit/developer is zero-rated like an export.
 *  - A purchase from a supplier with no GSTIN, or registered under the
 *    composition scheme, carries no GST (PUR-01 / G2B-04). Reverse charge is
 *    not applied: it is only notified for specific goods/services.
 *  - A company with GST switched off charges no GST.
 */
export function resolveTaxRegime(input: {
  company: TaxCompanyInfo;
  party: TaxPartyInfo;
  isPurchaseSide: boolean;
  /** Place of supply entered on the document, used when the party has no state. */
  placeOfSupply?: string | null;
  exportWithIgst?: boolean;
  /** The user marked a sale as an export although the party master says India. */
  forceExport?: boolean;
}): TaxRegimeResult {
  const { company, party, isPurchaseSide } = input;
  const companyState = gstinStateCode(company.gstinNumber) || (company.stateCode ? String(company.stateCode) : null);
  const partyGstinState = gstinStateCode(party.gstinNumber);
  const partyState =
    partyGstinState ||
    (party.stateCode ? String(party.stateCode) : null) ||
    (input.placeOfSupply ? String(input.placeOfSupply) : null);

  if (company.gstEnabled === false) {
    return { regime: 'NO_GST', isSameState: true, chargeGst: false, placeOfSupply: partyState, label: 'No GST (company not registered)' };
  }

  if (isForeignParty(party) || (!isPurchaseSide && input.forceExport)) {
    if (isPurchaseSide) {
      return { regime: 'IMPORT', isSameState: false, chargeGst: false, placeOfSupply: FOREIGN_STATE_CODE, label: 'Import (IGST paid at customs)' };
    }
    const withIgst = !!input.exportWithIgst;
    return {
      regime: 'EXPORT',
      isSameState: false,
      chargeGst: withIgst,
      placeOfSupply: FOREIGN_STATE_CODE,
      label: withIgst ? 'Export with payment of IGST' : 'Export under LUT (zero-rated)',
    };
  }

  const regType = String(party.gstRegType ?? '').toUpperCase();
  if (!isPurchaseSide && (regType === 'SEZ_UNIT' || regType === 'SEZ_DEVELOPER')) {
    const withIgst = !!input.exportWithIgst;
    return {
      regime: 'SEZ',
      isSameState: false,
      chargeGst: withIgst,
      placeOfSupply: partyState,
      label: withIgst ? 'SEZ supply with payment of IGST' : 'SEZ supply under LUT (zero-rated)',
    };
  }

  if (isPurchaseSide) {
    const hasGstin = !!String(party.gstinNumber ?? '').trim();
    if (!hasGstin || regType === 'UNREGISTERED' || regType === 'COMPOSITION') {
      return {
        regime: 'UNREGISTERED_SUPPLIER',
        isSameState: !companyState || !partyState || companyState === partyState,
        chargeGst: false,
        placeOfSupply: companyState,
        label: regType === 'COMPOSITION' ? 'Composition supplier (no GST)' : 'Unregistered supplier (no GST)',
      };
    }
  }

  // Unresolvable on either side: keep the previous intra-state default.
  const isSameState = !companyState || !partyState || companyState === partyState;
  return {
    regime: isSameState ? 'INTRA_STATE' : 'INTER_STATE',
    isSameState,
    chargeGst: true,
    placeOfSupply: partyState,
    label: isSameState ? 'Intra-state (CGST + SGST)' : 'Inter-state (IGST)',
  };
}

// ─── Saved-invoice helpers ────────────────────────────────────────────────────

/**
 * Recover the header Add % / Less % of a saved invoice from its lines.
 * The header has no columns for them; every line stores `discountPct` and
 * `lessPct` = discount + header less, and its add amount is implied by its
 * taxable value. Used when an invoice is reopened (INV-03) and by the view.
 */
export function deriveHeaderAdjustments(
  items:
    | Array<{
        grossAmount?: unknown;
        discountPct?: unknown;
        lessPct?: unknown;
        netAmount?: unknown;
        cgstAmount?: unknown;
        sgstAmount?: unknown;
        igstAmount?: unknown;
      }>
    | null
    | undefined,
): { addPct: number; lessPct: number } {
  if (!items || items.length === 0) return { addPct: 0, lessPct: 0 };
  // The largest line gives the most precise back-calculation.
  const best = [...items].sort((a, b) => num(b.grossAmount) - num(a.grossAmount))[0];
  const gross = num(best.grossAmount);
  if (gross <= 0) return { addPct: 0, lessPct: 0 };
  const discountPct = num(best.discountPct);
  const lessPct = Math.max(0, round2(num(best.lessPct) - discountPct));
  const discount = round2((gross * discountPct) / 100);
  const lessAmount = round2((gross * lessPct) / 100);
  const taxable = num(best.netAmount) - num(best.cgstAmount) - num(best.sgstAmount) - num(best.igstAmount);
  const addAmount = round2(taxable - gross + discount + lessAmount);
  const addPct = addAmount > 0 ? round2((addAmount / gross) * 100) : 0;
  return { addPct, lessPct };
}

export interface ExtraCharge {
  id?: string;
  name: string;
  hsn?: string;
  currency?: CalcCurrency;
  amount: number;
}

const EXTRA_CHARGES_RE = /__EXTRA_CHARGES__:(.*?)(?:__END__|$)/;

/** Extra charges kept in the narration marker of a saved invoice (INV-06). */
export function parseExtraCharges(narration: string | null | undefined): ExtraCharge[] {
  if (!narration || !narration.includes('__EXTRA_CHARGES__:')) return [];
  try {
    const m = narration.match(EXTRA_CHARGES_RE);
    const parsed = m && m[1] ? JSON.parse(m[1]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The narration without the machine-readable extra-charges marker. */
export function stripExtraCharges(narration: string | null | undefined): string {
  return String(narration ?? '')
    .replace(/__EXTRA_CHARGES__:.*?(__END__|$)/g, '')
    .trim();
}

/** Total of extra charges expressed in the invoice currency. */
export function extraChargesTotal(
  charges: ExtraCharge[] | null | undefined,
  invoiceCurrency: CalcCurrency,
  exchangeRate: number,
): number {
  return round2(
    (charges ?? []).reduce(
      (acc, c) =>
        acc + convertAmount(num(c.amount), (c.currency as CalcCurrency) || invoiceCurrency, invoiceCurrency, exchangeRate),
      0,
    ),
  );
}

/** Money in Indian digit grouping (₹2,00,000.00 / $5,288.87). */
export function formatMoney(amount: unknown, currency: CalcCurrency | string | null | undefined = 'INR'): string {
  const v = round2(num(amount));
  const sym = currency === 'USD' ? '$' : '₹';
  const body = Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${v < 0 ? '-' : ''}${sym}${body}`;
}
