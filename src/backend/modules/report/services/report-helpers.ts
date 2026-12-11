// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Shared report math (GST / Outstanding / Dashboard / MIS)
//
// One place for the rules every summary screen must agree on:
//  • Books are kept in INR. A USD document is converted with ITS OWN
//    exchange rate, never added to rupees as-is.
//  • Returns and purchase credit notes reduce sales / purchases; they are
//    never added as if they were further invoices.
//  • "Sales" / "Purchases" on summary tiles mean the taxable value
//    (ex-GST, ex round-off), net of returns.
// ═══════════════════════════════════════════════════════════════

export const POSTED_INVOICE_STATUSES = ['SAVED', 'APPROVED'];

/** Round to paise without float noise (1.005 -> 1.01). */
export const r2 = (v: number): number => {
  const n = Number(v) || 0;
  return Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100;
};

/** Multiplier that turns a document amount into INR. */
export function docRate(doc: { transactionCurrency?: any; exchangeRate?: any } | null | undefined): number {
  if (!doc || doc.transactionCurrency !== 'USD') return 1;
  const rate = Number(doc.exchangeRate);
  return rate > 0 ? rate : 1;
}

export const toInr = (amount: any, doc: { transactionCurrency?: any; exchangeRate?: any } | null | undefined): number =>
  r2((Number(amount) || 0) * docRate(doc));

/** +1 for documents that increase sales, -1 for those that reduce them. */
export function saleSign(invoiceType: string): 1 | -1 {
  return invoiceType === 'SALE_RETURN' ? -1 : 1;
}

/**
 * +1 for documents that increase purchases. A purchase return and a purchase
 * credit note (stored as PURCHASE_DEBIT_NOTE, numbered PDN-) both reduce them.
 */
export function purchaseSign(invoiceType: string): 1 | -1 {
  return invoiceType === 'PURCHASE_RETURN' || invoiceType === 'PURCHASE_DEBIT_NOTE' ? -1 : 1;
}

/** Human label for a document type, as GST returns name it. */
export function docLabel(invoiceType: string): string {
  switch (invoiceType) {
    case 'SALE_INVOICE': return 'Invoice';
    case 'SALE_RETURN': return 'Credit Note (Sale Return)';
    case 'SALE_DEBIT_NOTE': return 'Debit Note';
    case 'PURCHASE_INVOICE': return 'Bill';
    case 'PURCHASE_RETURN': return 'Debit Note (Purchase Return)';
    case 'PURCHASE_DEBIT_NOTE': return 'Credit Note (Supplier)';
    default: return invoiceType || '—';
  }
}

/**
 * Taxable value of an invoice header in its own currency: net minus tax minus
 * round-off. The header has no stored taxable column; using "net - tax" put the
 * round-off into the taxable value (GST-04, SI-3 = 1,71,500.50).
 */
export function headerTaxable(inv: any): number {
  const net = Number(inv?.netAmount || 0);
  const tax =
    Number(inv?.totalCgst || 0) + Number(inv?.totalSgst || 0) + Number(inv?.totalIgst || 0) + Number(inv?.totalCess || 0);
  const roundOff = Number(inv?.roundOff || 0);
  // TDS deducted on a purchase reduces the stored net; TCS collected on a sale adds to it.
  // Neither is part of the taxable value.
  const tds = Number(inv?.totalTds || 0);
  const tcs = Number(inv?.totalTcs || 0);
  return r2(net - tax - roundOff + tds - tcs);
}

/** Taxable value of a line in its own currency. */
export function lineTaxable(item: any): number {
  const net = Number(item?.netAmount || 0);
  const tax =
    Number(item?.cgstAmount || 0) + Number(item?.sgstAmount || 0) + Number(item?.igstAmount || 0) + Number(item?.cessAmount || 0);
  return r2(net - tax);
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD of a DATE column (Prisma returns them at 00:00 UTC). */
export function dateKey(d: Date | string | null | undefined): string {
  if (!d) return '';
  const x = new Date(d);
  if (isNaN(x.getTime())) return '';
  return `${x.getUTCFullYear()}-${pad2(x.getUTCMonth() + 1)}-${pad2(x.getUTCDate())}`;
}

/** dd-mm-yyyy of a DATE column (the GST portal date format). */
export function dmy(d: Date | string | null | undefined): string {
  const k = dateKey(d);
  if (!k) return '';
  const [y, m, day] = k.split('-');
  return `${day}-${m}-${y}`;
}

/** Today's date (local machine date) as YYYY-MM-DD. */
export function localTodayKey(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** Filter range covering today's local date on a DATE column. */
export function todayDateRange(now: Date = new Date()): { gte: Date; lte: Date } {
  const start = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  return { gte: start, lte: new Date(start.getTime() + 86400000 - 1) };
}

/** Whole days between a DATE column value and today's local date. */
export function daysSince(d: Date | string, now: Date = new Date()): number {
  const k = dateKey(d);
  if (!k) return 0;
  const [y, m, day] = k.split('-').map(Number);
  const a = Date.UTC(y, m - 1, day);
  const b = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.floor((b - a) / 86400000);
}

export function isForeignParty(party: any): boolean {
  const country = String(party?.country || '').trim().toLowerCase();
  return !!country && !['india', 'in', 'ind', 'bharat'].includes(country);
}

export function validGstin(v: any): string {
  const g = String(v || '').trim().toUpperCase();
  return /^[0-9]{2}[A-Z0-9]{13}$/.test(g) ? g : '';
}

// ───────────────────────────────────────────────────────────────
// Outstanding (receivables / payables), bill-wise, in INR
// ───────────────────────────────────────────────────────────────

export type OutstandingSide = 'RECEIVABLE' | 'PAYABLE';

export interface OutstandingDoc {
  partyId: number;
  billNumber: string;
  docType: string;
  docLabel: string;
  date: Date;
  dueDate: Date | null;
  currency: 'INR' | 'USD';
  exchangeRate: number;
  sign: 1 | -1;
  /** Signed, document currency. */
  netAmount: number;
  /** Signed, document currency. */
  outstanding: number;
  /** Signed, INR at the document's own rate. */
  netInr: number;
  /** Signed, INR at the document's own rate. */
  outstandingInr: number;
  isOpening: boolean;
}

type GroupKind = 'DEBTOR' | 'CREDITOR' | null;

async function loadGroupKinds(prisma: any, companyId: number): Promise<Map<number, GroupKind>> {
  const groups: any[] = await prisma.accountGroup.findMany({
    where: { companyId },
    select: { id: true, groupName: true, parentGroupId: true },
  });
  const byId = new Map<number, any>(groups.map((g) => [g.id, g]));
  const kinds = new Map<number, GroupKind>();
  for (const g of groups) {
    let cur: any = g;
    let kind: GroupKind = null;
    for (let depth = 0; cur && depth < 20; depth++) {
      const name = String(cur.groupName || '').toLowerCase();
      if (name.includes('debtor')) { kind = 'DEBTOR'; break; }
      if (name.includes('creditor')) { kind = 'CREDITOR'; break; }
      cur = cur.parentGroupId ? byId.get(cur.parentGroupId) : null;
    }
    kinds.set(g.id, kind);
  }
  return kinds;
}

/**
 * Every open item on one side of the books, signed and converted to INR:
 * invoices (returns / credit notes negative), job-work bills from the
 * outstanding-bill table, and party opening balances. Parties are picked by
 * the documents they carry, not only by the name of their group.
 */
export async function loadOutstandingDocs(
  prisma: any,
  companyId: number,
  side: OutstandingSide,
): Promise<{ docs: OutstandingDoc[]; accounts: Map<number, any>; groupKinds: Map<number, GroupKind> }> {
  const isReceivable = side === 'RECEIVABLE';
  const docs: OutstandingDoc[] = [];

  const invoices: any[] = isReceivable
    ? await prisma.saleInvoice.findMany({
        where: { companyId, isDeleted: false, status: { in: POSTED_INVOICE_STATUSES } },
        select: {
          id: true, customerId: true, invoiceType: true, voucherNumber: true, billNumber: true,
          invoiceDate: true, dueDate: true, creditDays: true, netAmount: true, outstandingAmount: true,
          transactionCurrency: true, exchangeRate: true,
        },
      })
    : await prisma.purchaseInvoice.findMany({
        where: { companyId, isDeleted: false, status: { in: POSTED_INVOICE_STATUSES } },
        select: {
          id: true, supplierId: true, invoiceType: true, voucherNumber: true, billNumber: true,
          invoiceDate: true, dueDate: true, creditDays: true, netAmount: true, outstandingAmount: true,
          transactionCurrency: true, exchangeRate: true,
        },
      });

  for (const inv of invoices) {
    const sign = isReceivable ? saleSign(inv.invoiceType) : purchaseSign(inv.invoiceType);
    const rate = docRate(inv);
    const out = Number(inv.outstandingAmount ?? 0);
    const net = Number(inv.netAmount || 0);
    let dueDate: Date | null = inv.dueDate ? new Date(inv.dueDate) : null;
    if (!dueDate && Number(inv.creditDays) > 0 && sign > 0) {
      dueDate = new Date(new Date(inv.invoiceDate).getTime() + Number(inv.creditDays) * 86400000);
    }
    docs.push({
      partyId: isReceivable ? inv.customerId : inv.supplierId,
      billNumber: inv.voucherNumber || inv.billNumber,
      docType: inv.invoiceType,
      docLabel: docLabel(inv.invoiceType),
      date: inv.invoiceDate,
      dueDate,
      currency: inv.transactionCurrency === 'USD' ? 'USD' : 'INR',
      exchangeRate: rate,
      sign,
      netAmount: r2(sign * net),
      outstanding: r2(sign * out),
      netInr: r2(sign * net * rate),
      outstandingInr: r2(sign * out * rate),
      isOpening: false,
    });
  }

  // Bills that live only in the outstanding-bill table (job work income /
  // contractor expense). Invoice-sourced rows, if any exist, are already
  // covered above and are skipped to avoid counting a bill twice.
  const invoiceSourceTypes = [
    'SALE_INVOICE', 'SALE_RETURN', 'SALE_DEBIT_NOTE',
    'PURCHASE_INVOICE', 'PURCHASE_RETURN', 'PURCHASE_DEBIT_NOTE',
  ];
  const bills: any[] = await prisma.outstandingBill.findMany({
    where: {
      companyId,
      billType: isReceivable ? 'DEBIT' : 'CREDIT',
      sourceVoucherType: { notIn: invoiceSourceTypes },
    },
  });
  for (const b of bills) {
    const rate = docRate(b);
    const out = Number(b.outstandingAmount || 0);
    const net = Number(b.originalAmount || 0);
    docs.push({
      partyId: b.accountId,
      billNumber: b.billNumber,
      docType: String(b.sourceVoucherType),
      docLabel: String(b.sourceVoucherType) === 'JOB_INCOME' ? 'Job Work Bill' : String(b.sourceVoucherType) === 'JOB_EXPENSE' ? 'Job Work Expense' : String(b.sourceVoucherType),
      date: b.billDate,
      dueDate: b.dueDate ? new Date(b.dueDate) : null,
      currency: b.transactionCurrency === 'USD' ? 'USD' : 'INR',
      exchangeRate: rate,
      sign: 1,
      netAmount: r2(net),
      outstanding: r2(out),
      netInr: r2(net * rate),
      outstandingInr: r2(out * rate),
      isOpening: false,
    });
  }

  const [accountRows, groupKinds] = await Promise.all([
    prisma.account.findMany({
      where: { companyId, isDeleted: false },
      select: {
        id: true, accountName: true, accountGroupId: true, creditDays: true, creditLimit: true,
        openingBalanceAmount: true, openingBalanceType: true, isBroker: true,
      },
    }),
    loadGroupKinds(prisma, companyId),
  ]);
  const accounts = new Map<number, any>(accountRows.map((a: any) => [a.id, a]));

  // Opening balances. They are in INR (the books currency) and have no
  // bill-wise settlement record, so the full opening is treated as open.
  const fy =
    (await prisma.financialYear.findFirst({ where: { companyId, isActive: true }, select: { fromDate: true } })) ||
    (await prisma.financialYear.findFirst({ where: { companyId }, orderBy: { fromDate: 'asc' }, select: { fromDate: true } }));
  const openingDate: Date = fy?.fromDate ? new Date(fy.fromDate) : new Date();
  const partiesWithDocs = new Set(docs.map((d) => d.partyId));

  for (const acc of accountRows) {
    const amt = Number(acc.openingBalanceAmount || 0);
    if (amt <= 0 || !acc.openingBalanceType) continue;
    const kind = groupKinds.get(acc.accountGroupId) || null;
    const isDebit = acc.openingBalanceType === 'DEBIT';
    let include = false;
    if (isReceivable) include = kind === 'DEBTOR' || (kind === null && partiesWithDocs.has(acc.id) && isDebit);
    else include = kind === 'CREDITOR' || (kind === null && partiesWithDocs.has(acc.id) && !isDebit);
    if (!include) continue;
    const signed = isReceivable ? (isDebit ? amt : -amt) : (isDebit ? -amt : amt);
    docs.push({
      partyId: acc.id,
      billNumber: 'Opening Balance',
      docType: 'OPENING',
      docLabel: 'Opening Balance',
      date: openingDate,
      dueDate: null,
      currency: 'INR',
      exchangeRate: 1,
      sign: signed >= 0 ? 1 : -1,
      netAmount: r2(signed),
      outstanding: r2(signed),
      netInr: r2(signed),
      outstandingInr: r2(signed),
      isOpening: true,
    });
  }

  return { docs, accounts, groupKinds };
}

/** A document is overdue only when its due date is strictly before today. */
export function isOverdue(doc: OutstandingDoc, now: Date = new Date()): boolean {
  if (!doc.dueDate || doc.outstanding <= 0) return false;
  return dateKey(doc.dueDate) < localTodayKey(now);
}

export interface OutstandingPartyRow {
  id: number;
  accountName: string;
  creditDays: number;
  creditLimit: number;
  /** INR (USD documents converted at their own rate). */
  totalOutstanding: number;
  /** Signed sum of USD documents, in USD (shown alongside, never added to INR). */
  totalOutstandingUsd: number;
  openingBalance: number;
  overdueAmount: number;
  aging: {
    bucket_0_30: number;
    bucket_31_60: number;
    bucket_61_90: number;
    bucket_91_180: number;
    bucket_181_365: number;
    bucket_above_365: number;
  };
  bills: {
    billNumber: string;
    docLabel: string;
    date: string;
    dueDate: string | null;
    currency: 'INR' | 'USD';
    exchangeRate: number;
    outstanding: number;
    outstandingInr: number;
    ageDays: number;
    overdue: boolean;
  }[];
}

/** Party-wise, bill-wise outstanding statement for one side of the books. */
export async function computeOutstanding(
  prisma: any,
  companyId: number,
  side: OutstandingSide,
  now: Date = new Date(),
): Promise<OutstandingPartyRow[]> {
  const { docs, accounts } = await loadOutstandingDocs(prisma, companyId, side);
  const rows = new Map<number, OutstandingPartyRow>();

  for (const d of docs) {
    if (Math.abs(d.outstanding) < 0.005) continue;
    const acc = accounts.get(d.partyId);
    if (!acc) continue;
    let row = rows.get(d.partyId);
    if (!row) {
      row = {
        id: acc.id,
        accountName: acc.accountName,
        creditDays: Number(acc.creditDays || 0),
        creditLimit: Number(acc.creditLimit || 0),
        totalOutstanding: 0,
        totalOutstandingUsd: 0,
        openingBalance: 0,
        overdueAmount: 0,
        aging: { bucket_0_30: 0, bucket_31_60: 0, bucket_61_90: 0, bucket_91_180: 0, bucket_181_365: 0, bucket_above_365: 0 },
        bills: [],
      };
      rows.set(d.partyId, row);
    }
    const age = Math.max(0, daysSince(d.date, now));
    const overdue = isOverdue(d, now);
    row.totalOutstanding += d.outstandingInr;
    if (d.currency === 'USD') row.totalOutstandingUsd += d.outstanding;
    if (d.isOpening) row.openingBalance += d.outstandingInr;
    if (overdue) row.overdueAmount += d.outstandingInr;
    const a = row.aging;
    if (age <= 30) a.bucket_0_30 += d.outstandingInr;
    else if (age <= 60) a.bucket_31_60 += d.outstandingInr;
    else if (age <= 90) a.bucket_61_90 += d.outstandingInr;
    else if (age <= 180) a.bucket_91_180 += d.outstandingInr;
    else if (age <= 365) a.bucket_181_365 += d.outstandingInr;
    else a.bucket_above_365 += d.outstandingInr;
    row.bills.push({
      billNumber: d.billNumber,
      docLabel: d.docLabel,
      date: dateKey(d.date),
      dueDate: d.dueDate ? dateKey(d.dueDate) : null,
      currency: d.currency,
      exchangeRate: d.exchangeRate,
      outstanding: d.outstanding,
      outstandingInr: d.outstandingInr,
      ageDays: age,
      overdue,
    });
  }

  const list = Array.from(rows.values()).map((row) => {
    const a = row.aging;
    return {
      ...row,
      totalOutstanding: r2(row.totalOutstanding),
      totalOutstandingUsd: r2(row.totalOutstandingUsd),
      openingBalance: r2(row.openingBalance),
      // Overdue can never exceed what is actually still open for the party.
      overdueAmount: r2(Math.max(0, Math.min(row.overdueAmount, row.totalOutstanding))),
      aging: {
        bucket_0_30: r2(a.bucket_0_30),
        bucket_31_60: r2(a.bucket_31_60),
        bucket_61_90: r2(a.bucket_61_90),
        bucket_91_180: r2(a.bucket_91_180),
        bucket_181_365: r2(a.bucket_181_365),
        bucket_above_365: r2(a.bucket_above_365),
      },
      bills: row.bills.sort((x, y) => x.date.localeCompare(y.date)),
    };
  });

  return list
    .filter((r) => Math.abs(r.totalOutstanding) >= 0.01 || Math.abs(r.totalOutstandingUsd) >= 0.01)
    .sort((x, y) => x.accountName.localeCompare(y.accountName));
}
