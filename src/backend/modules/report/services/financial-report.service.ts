// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Financial Report Sub-Service
// ═══════════════════════════════════════════════════════════════
//
// Conventions used throughout this file:
//  • Every balance is "Dr-positive": debit balances are > 0, credit balances < 0.
//    Account opening balances carry their side from `openingBalanceType`.
//  • GL `voucherDate` is a DATE column, returned by Prisma as UTC midnight, so
//    report periods are built from 'YYYY-MM-DD' strings as UTC day bounds.
//  • All amounts leave this service rounded to 2 decimals (books currency INR).
//  • Reports are read-only: nothing here creates ledgers or GL rows.

import { Injectable, Inject } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';

// ─── Small helpers ────────────────────────────────────────────

/** Round to paise and drop float noise / negative zero. */
const r2 = (n: number): number => {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
};

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Today's date in the machine's local time zone (IST for our users), as YYYY-MM-DD. */
const localToday = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

/** Normalise an incoming date string to YYYY-MM-DD (accepts full ISO strings too). */
const toDayStr = (s?: string | null): string | null => {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const dayStart = (day: string): Date => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
};

const dayEnd = (day: string): Date => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999));
};

const addDays = (day: string, n: number): string => {
  const dt = dayStart(day);
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
};

/** April-to-March Indian financial year start for a day. */
const aprilFyStart = (day: string): string => {
  const [y, m] = day.split('-').map(Number);
  return `${m >= 4 ? y : y - 1}-04-01`;
};

const VOUCHER_LABELS: Record<string, string> = {
  SALE_INVOICE: 'Sales Invoice',
  SALE_RETURN: 'Sales Return',
  SALE_DEBIT_NOTE: 'Sales Debit Note',
  PURCHASE_INVOICE: 'Purchase Invoice',
  PURCHASE_RETURN: 'Purchase Return',
  PURCHASE_DEBIT_NOTE: 'Purchase Debit Note',
  CASH_PAYMENT: 'Cash Payment',
  CASH_RECEIPT: 'Cash Receipt',
  BANK_PAYMENT: 'Bank Payment',
  BANK_RECEIPT: 'Bank Receipt',
  JOURNAL_VOUCHER: 'Journal',
  JOB_INCOME: 'Job Work Income',
  JOB_EXPENSE: 'Job Work Expense',
  MEMO_TRADING: 'Trading Memo',
  MEMO_JOB_WORK: 'Job Work Memo',
  MEMO_SALE_ORDER: 'Sale Order',
  MEMO_PURCHASE_ORDER: 'Purchase Order',
  MEMO_CERTIFICATION: 'Certification Memo',
  MEMO_INTERNAL: 'Internal Memo',
  STOCK_ENTRY: 'Stock Entry',
  STOCK_ADJUSTMENT: 'Stock Adjustment',
  STOCK_CONVERSION: 'Stock Conversion',
  OPENING: 'Opening',
  LOAN_VOUCHER: 'Loan',
  CONTRA: 'Contra',
};

export const voucherTypeLabel = (t?: string | null): string => {
  if (!t) return '—';
  const key = String(t);
  if (VOUCHER_LABELS[key]) return VOUCHER_LABELS[key];
  return key
    .toLowerCase()
    .split('_')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
};

const VOUCHER_TOKEN_RE = new RegExp(`\\b(${Object.keys(VOUCHER_LABELS).join('|')})\\b`, 'g');

/** Readable narration: enum tokens become labels, empty "₹0 note adjustment" suffixes are dropped. */
export const humanizeNarration = (n?: string | null): string | null => {
  if (!n) return n ?? null;
  return String(n)
    .replace(/\s*\(Includes note adjustment of ₹\s*0(?:\.0+)?\)/gi, '')
    .replace(/\bSALE DEBIT_NOTE\b/g, 'Sales Debit Note')
    .replace(/\bPURCHASE DEBIT_NOTE\b/g, 'Purchase Debit Note')
    .replace(VOUCHER_TOKEN_RE, (m) => VOUCHER_LABELS[m] || m)
    .trim();
};

/** A packet's cost per carat in INR (books currency). Mirrors the stock report's rule. */
function costPerCaratInrOf(p: any): number {
  if (p?.costPerCaratInr != null) return Number(p.costPerCaratInr);
  const raw = Number(p?.costPerCarat || 0);
  return p?.costCurrency === 'USD' ? raw * (Number(p?.costExchangeRate) || 1) : raw;
}

// Statuses that still count as stock owned and on hand (at a job worker or out on
// memo is still ours). SOLD / RETURNED / ARCHIVED / PROCESSED (consumed by a
// conversion) are excluded.
const ON_HAND_STATUSES = new Set(['CREATED', 'PURCHASED', 'AVAILABLE', 'HOLD', 'JOB_WORK', 'DAMAGED']);
const INWARD_MOVES = new Set(['STOCK_CREATION', 'PURCHASE', 'SALES_RETURN']);
const OUTWARD_MOVES = new Set(['SALES', 'PURCHASE_RETURN']);

type Side = 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE';

interface AcctInfo {
  id: number;
  accountName: string;
  groupName: string;
  nature: string;
  side: Side;
  /** Lower-cased group names from the account's own group up to the root group. */
  chain: string[];
  isCapital: boolean;
  /** Signed (Dr-positive) opening balance of the account. */
  opening: number;
  phone: string;
  address: string;
}

type PlCategory = 'SALES' | 'JOB_INCOME' | 'OTHER_INCOME' | 'PURCHASES' | 'JOB_EXPENSE' | 'DIRECT_EXPENSE' | 'INDIRECT_EXPENSE';

interface StockSnapshot {
  packets: any[];
  moves: Map<number, any[]>;
}

@Injectable()
export class FinancialReportService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  // ─── Shared loaders ──────────────────────────────────────────

  /**
   * All ledgers of the company with their group chain and normalised side.
   * Soft-deleted ledgers are included only when they still carry GL postings or
   * an opening balance, so the Trial Balance never silently drops amounts.
   */
  private async loadAccounts(companyId: number): Promise<AcctInfo[]> {
    const [groups, accounts, glAccounts] = await Promise.all([
      this.prisma.accountGroup.findMany({ where: { companyId } }),
      this.prisma.account.findMany({ where: { companyId } }),
      (this.prisma as any).generalLedgerEntry.groupBy({ by: ['accountId'], where: { companyId } }),
    ]);
    const withGl = new Set<number>((glAccounts as any[]).map((g) => g.accountId));
    const groupMap = new Map<number, any>(groups.map((g) => [g.id, g]));

    const result: AcctInfo[] = [];
    for (const acc of accounts) {
      const opening = Number(acc.openingBalanceAmount || 0);
      if (acc.isDeleted && !withGl.has(acc.id) && Math.abs(opening) < 0.005) continue;

      const chain: string[] = [];
      let nature = '';
      const seen = new Set<number>();
      let g = groupMap.get(acc.accountGroupId);
      const leaf = g;
      while (g && !seen.has(g.id)) {
        seen.add(g.id);
        chain.push(String(g.groupName || '').toLowerCase());
        if (!nature && g.nature) nature = String(g.nature);
        g = g.parentGroupId ? groupMap.get(g.parentGroupId) : null;
      }

      result.push({
        id: acc.id,
        accountName: acc.isDeleted ? `${acc.accountName} (deleted)` : acc.accountName,
        groupName: leaf?.groupName || 'Primary',
        nature: nature || 'Assets',
        side: this.sideOf(nature, chain),
        chain,
        isCapital: chain.some((c) => c.includes('capital') || c.includes('reserve')) || nature.toUpperCase().includes('EQUITY'),
        opening: acc.openingBalanceType === 'CREDIT' ? -opening : opening,
        phone: acc.phone || acc.mobile || '',
        address: [acc.addressLine1, acc.addressLine2, acc.city].filter(Boolean).join(', '),
      });
    }
    return result;
  }

  private sideOf(nature: string, chain: string[]): Side {
    const n = (nature || '').toUpperCase();
    if (n.includes('ASSET')) return 'ASSET';
    if (n.includes('LIAB') || n.includes('EQUITY') || n.includes('CAPITAL')) return 'LIABILITY';
    if (n.includes('INCOME') || n.includes('REVENUE')) return 'INCOME';
    if (n.includes('EXPENSE') || n.includes('COST')) return 'EXPENSE';
    const root = chain[chain.length - 1] || '';
    if (root.includes('income')) return 'INCOME';
    if (root.includes('expense')) return 'EXPENSE';
    if (root.includes('liabilit') || root.includes('capital')) return 'LIABILITY';
    return 'ASSET';
  }

  private chainHas(a: AcctInfo, ...needles: string[]) {
    return a.chain.some((c) => needles.some((n) => c.includes(n)));
  }

  private isJobHead(a: AcctInfo) {
    const name = a.accountName.toLowerCase();
    const inChain = a.chain.some((c) => c.includes('job') && !c.includes('worker'));
    return inChain || (name.includes('job') && !name.includes('worker'));
  }

  /** P&L bucket for an Income / Expense ledger, decided by its group hierarchy. */
  private plCategory(a: AcctInfo): PlCategory {
    const name = a.accountName.toLowerCase();
    if (a.side === 'INCOME') {
      if (this.chainHas(a, 'indirect')) return 'OTHER_INCOME';
      if (this.isJobHead(a)) return 'JOB_INCOME';
      if (this.chainHas(a, 'sales', 'direct income') || name.includes('sales')) return 'SALES';
      return 'OTHER_INCOME';
    }
    if (this.chainHas(a, 'indirect')) return 'INDIRECT_EXPENSE';
    if (this.isJobHead(a)) return 'JOB_EXPENSE';
    if (this.chainHas(a, 'purchase') || name.includes('purchase')) return 'PURCHASES';
    if (this.chainHas(a, 'direct')) return 'DIRECT_EXPENSE';
    return 'INDIRECT_EXPENSE';
  }

  private isCashOrBank(a: AcctInfo) {
    return a.side === 'ASSET' && this.chainHas(a, 'cash', 'bank');
  }

  private isCash(a: AcctInfo) {
    return this.chainHas(a, 'cash') || a.accountName.toLowerCase().includes('cash');
  }

  private isUsd(a: AcctInfo) {
    return /\busd\b|\(usd\)|\$/i.test(a.accountName);
  }

  /** Dr / Cr totals per account for GL rows matching a date filter. */
  private async glTotals(companyId: number, voucherDate?: Record<string, Date>, accountIds?: number[]) {
    const where: any = { companyId };
    if (voucherDate) where.voucherDate = voucherDate;
    if (accountIds) where.accountId = { in: accountIds };
    const rows = await (this.prisma as any).generalLedgerEntry.groupBy({
      by: ['accountId', 'debitCreditType'],
      where,
      _sum: { amount: true },
    });
    const map = new Map<number, { dr: number; cr: number }>();
    for (const row of rows as any[]) {
      if (!map.has(row.accountId)) map.set(row.accountId, { dr: 0, cr: 0 });
      const rec = map.get(row.accountId)!;
      const amt = Number(row._sum?.amount || 0);
      if (row.debitCreditType === 'DEBIT') rec.dr += amt;
      else if (row.debitCreditType === 'CREDIT') rec.cr += amt;
    }
    return map;
  }

  /** Start of the company's financial year containing `day` (falls back to 1 April). */
  private async fyStartFor(companyId: number, day: string): Promise<string> {
    try {
      const fy = await this.prisma.financialYear.findFirst({
        where: { companyId, isDeleted: false, fromDate: { lte: dayStart(day) }, toDate: { gte: dayStart(day) } },
        orderBy: { fromDate: 'desc' },
      });
      if (fy?.fromDate) return new Date(fy.fromDate).toISOString().slice(0, 10);
    } catch {
      /* fall through to the April rule */
    }
    return aprilFyStart(day);
  }

  /** Voucher / bill numbers for GL rows that were posted without `sourceBillNumber`. */
  private async resolveVoucherRefs(companyId: number, entries: any[]): Promise<Map<string, string>> {
    const refs = new Map<string, string>();
    const need: Record<string, Set<number>> = { SALE: new Set(), PURCHASE: new Set(), CASHBANK: new Set(), JOURNAL: new Set(), JOB: new Set() };
    for (const e of entries) {
      if (e.sourceBillNumber) continue;
      const t = String(e.sourceVoucherType || '');
      const id = Number(e.sourceVoucherId);
      if (!id) continue;
      if (t.startsWith('SALE_')) need.SALE.add(id);
      else if (t.startsWith('PURCHASE_')) need.PURCHASE.add(id);
      else if (t.startsWith('CASH_') || t.startsWith('BANK_')) need.CASHBANK.add(id);
      else if (t === 'JOURNAL_VOUCHER') need.JOURNAL.add(id);
      else if (t.startsWith('JOB_')) need.JOB.add(id);
    }
    const p = this.prisma as any;
    const load = async (kind: string, model: string, field: string) => {
      const ids = Array.from(need[kind]);
      if (ids.length === 0) return;
      try {
        const rows = await p[model].findMany({ where: { companyId, id: { in: ids } }, select: { id: true, [field]: true } });
        for (const r of rows) if (r[field]) refs.set(`${kind}:${r.id}`, String(r[field]));
      } catch {
        /* reference lookup is cosmetic; never fail the report on it */
      }
    };
    await Promise.all([
      load('SALE', 'saleInvoice', 'billNumber'),
      load('PURCHASE', 'purchaseInvoice', 'billNumber'),
      load('CASHBANK', 'cashBankVoucher', 'voucherNumber'),
      load('JOURNAL', 'journalVoucher', 'voucherNumber'),
      load('JOB', 'jobVoucher', 'billNumber'),
    ]);
    return refs;
  }

  private refFor(e: any, refs: Map<string, string>): string | null {
    if (e.sourceBillNumber) return e.sourceBillNumber;
    const t = String(e.sourceVoucherType || '');
    const kind = t.startsWith('SALE_') ? 'SALE'
      : t.startsWith('PURCHASE_') ? 'PURCHASE'
        : (t.startsWith('CASH_') || t.startsWith('BANK_')) ? 'CASHBANK'
          : t === 'JOURNAL_VOUCHER' ? 'JOURNAL'
            : t.startsWith('JOB_') ? 'JOB' : '';
    return (kind && refs.get(`${kind}:${e.sourceVoucherId}`)) || null;
  }

  // ─── Stock valuation (read-only, packet cost in INR) ─────────

  private async loadStock(companyId: number): Promise<StockSnapshot> {
    const p = this.prisma as any;
    const packets = await p.stockPacket.findMany({
      where: { companyId, isDeleted: false },
      select: {
        id: true,
        registrationDate: true,
        caratWeight: true,
        currentStatus: true,
        currentOwnership: true,
        costPerCarat: true,
        costPerCaratInr: true,
        costCurrency: true,
        costExchangeRate: true,
        sourcePacketId: true,
        sourceTransformId: true,
      },
    });
    const movements = await p.stockMovement.findMany({
      where: { stockPacket: { companyId, isDeleted: false } },
      select: { id: true, stockPacketId: true, movementDate: true, movementType: true, previousStatus: true, carats: true },
      orderBy: [{ movementDate: 'asc' }, { id: 'asc' }],
    });
    const moves = new Map<number, any[]>();
    for (const m of movements) {
      if (!moves.has(m.stockPacketId)) moves.set(m.stockPacketId, []);
      moves.get(m.stockPacketId)!.push(m);
    }
    return { packets, moves };
  }

  /** Date the packet first existed: its earliest movement or its registration, whichever is first. */
  private packetExistsFrom(p: any, moves: any[]): Date {
    const reg = new Date(p.registrationDate);
    if (moves.length === 0) return reg;
    const first = new Date(moves[0].movementDate);
    return first < reg ? first : reg;
  }

  /** Cost value (INR) of one packet as it stood at the end of `asOf`. */
  private packetValueAt(p: any, moves: any[], asOf: Date): number {
    if (p.currentOwnership === 'SUPPLIER_MEMO') return 0; // supplier's goods on memo, not ours
    if (this.packetExistsFrom(p, moves) > asOf) return 0;
    let carats = Number(p.caratWeight || 0);
    let status = p.currentStatus;
    let firstLater: any = null;
    for (const m of moves) {
      if (new Date(m.movementDate) <= asOf) continue;
      if (!firstLater) firstLater = m;
      const c = Number(m.carats || 0);
      if (OUTWARD_MOVES.has(m.movementType)) carats += c;
      else if (INWARD_MOVES.has(m.movementType)) carats -= c;
    }
    if (firstLater) status = firstLater.previousStatus;
    if (!ON_HAND_STATUSES.has(String(status))) return 0;
    if (carats <= 0.0005) return 0;
    return carats * costPerCaratInrOf(p);
  }

  private stockValueAt(snap: StockSnapshot, asOf: Date): number {
    let total = 0;
    for (const p of snap.packets) total += this.packetValueAt(p, snap.moves.get(p.id) || [], asOf);
    return r2(total);
  }

  /**
   * Opening stock for a period: stock on hand at the end of the previous day, plus
   * packets that entered stock during the period without any purchase voucher
   * (manual entry / import). Those have no purchase posting, so counting them only
   * as closing stock would show their full value as profit.
   */
  private openingStockFor(snap: StockSnapshot, startDay: string, end: Date) {
    const prevEnd = dayEnd(addDays(startDay, -1));
    const start = dayStart(startDay);
    let carried = 0;
    let unposted = 0;
    for (const p of snap.packets) {
      const moves = snap.moves.get(p.id) || [];
      carried += this.packetValueAt(p, moves, prevEnd);
      const existsFrom = this.packetExistsFrom(p, moves);
      const derived = p.sourcePacketId != null || p.sourceTransformId != null;
      const purchased = moves.some((m) => m.movementType === 'PURCHASE');
      if (!derived && !purchased && existsFrom >= start && existsFrom <= end) {
        const existsDay = existsFrom.toISOString().slice(0, 10);
        unposted += this.packetValueAt(p, moves, dayEnd(existsDay));
      }
    }
    return { carried: r2(carried), unposted: r2(unposted), total: r2(carried + unposted) };
  }

  // ─── Legacy posting check (read-only) ───────────────────────

  /**
   * Lists saved vouchers that have no General Ledger rows. This used to try to
   * re-post them on every report run, creating generic "Sales A/c" / "Purchase A/c"
   * ledgers as a side effect (and failing anyway on wrong field names). Reports
   * must never write to the books, so it now only reports the gaps.
   */
  async reconcileLegacyEntries(companyId: number) {
    const p = this.prisma as any;
    const missing: Array<{ voucherType: string; voucherTypeLabel: string; voucherId: number; voucherNumber: string; date: string | null }> = [];
    try {
      const posted = await p.generalLedgerEntry.groupBy({ by: ['sourceVoucherType', 'sourceVoucherId'], where: { companyId } });
      const has = new Set<string>((posted as any[]).map((r) => `${r.sourceVoucherType}:${r.sourceVoucherId}`));
      const push = (type: string, v: any, num: string, date: any) => {
        if (!has.has(`${type}:${v.id}`)) {
          missing.push({ voucherType: type, voucherTypeLabel: voucherTypeLabel(type), voucherId: v.id, voucherNumber: num, date: date ? new Date(date).toISOString().slice(0, 10) : null });
        }
      };
      const liveInvoice = { companyId, isDeleted: false, status: { notIn: ['DRAFT', 'CANCELLED', 'DELETED'] } };
      const [sales, purchases, cashBank, journals] = await Promise.all([
        p.saleInvoice.findMany({ where: liveInvoice, select: { id: true, invoiceType: true, billNumber: true, invoiceDate: true } }),
        p.purchaseInvoice.findMany({ where: liveInvoice, select: { id: true, invoiceType: true, billNumber: true, invoiceDate: true } }),
        p.cashBankVoucher.findMany({ where: { companyId, isDeleted: false, status: 'POSTED' }, select: { id: true, transactionType: true, voucherNumber: true, voucherDate: true } }),
        p.journalVoucher.findMany({ where: { companyId, isDeleted: false, status: 'POSTED' }, select: { id: true, voucherNumber: true, voucherDate: true } }),
      ]);
      for (const s of sales) push(s.invoiceType, s, s.billNumber, s.invoiceDate);
      for (const s of purchases) push(s.invoiceType, s, s.billNumber, s.invoiceDate);
      for (const c of cashBank) push(c.transactionType, c, c.voucherNumber, c.voucherDate);
      for (const j of journals) push('JOURNAL_VOUCHER', j, j.voucherNumber, j.voucherDate);
    } catch (err) {
      console.error('Unposted voucher check failed:', err);
    }
    return { count: missing.length, vouchers: missing };
  }

  // ─── General Ledger ─────────────────────────────────────────

  async getLedger(companyId: number, accountId: number | number[], startDateStr?: string, endDateStr?: string) {
    const startDay = toDayStr(startDateStr);
    const endDay = toDayStr(endDateStr);
    const start = startDay ? dayStart(startDay) : null;
    const end = endDay ? dayEnd(endDay) : null;

    const ids = Array.isArray(accountId) ? accountId : [accountId];
    const results = [];

    for (const id of ids) {
      const account = await this.prisma.account.findFirst({
        where: { id: Number(id), companyId, isDeleted: false },
        include: { accountGroup: true },
      });
      if (!account) continue;

      const rawOpening = Number(account.openingBalanceAmount || 0);
      let opening = account.openingBalanceType === 'CREDIT' ? -rawOpening : rawOpening;

      // Roll the opening forward to the period start.
      if (start) {
        const prior = await this.glTotals(companyId, { lt: start }, [account.id]);
        const rec = prior.get(account.id);
        if (rec) opening += rec.dr - rec.cr;
      }
      opening = r2(opening);

      const whereClause: any = { accountId: account.id, companyId };
      if (start || end) {
        whereClause.voucherDate = {};
        if (start) whereClause.voucherDate.gte = start;
        if (end) whereClause.voucherDate.lte = end;
      }

      const entries = await (this.prisma as any).generalLedgerEntry.findMany({
        where: whereClause,
        orderBy: [{ voucherDate: 'asc' }, { id: 'asc' }],
      });
      const refs = await this.resolveVoucherRefs(companyId, entries);

      let runningBalance = opening;
      let totalDebit = 0;
      let totalCredit = 0;

      const mappedStatements = entries.map((e: any) => {
        const amt = r2(Number(e.amount));
        const dcType = e.debitCreditType || e.debitCredit || 'CREDIT';
        const isDebit = dcType === 'DEBIT';
        if (isDebit) {
          runningBalance = r2(runningBalance + amt);
          totalDebit += amt;
        } else {
          runningBalance = r2(runningBalance - amt);
          totalCredit += amt;
        }

        return {
          id: e.id,
          voucherDate: e.voucherDate,
          sourceVoucherType: e.sourceVoucherType,
          voucherTypeLabel: voucherTypeLabel(e.sourceVoucherType),
          sourceVoucherId: e.sourceVoucherId,
          sourceBillNumber: this.refFor(e, refs),
          debitCreditType: dcType,
          debitCredit: dcType,
          amount: amt,
          originalCurrency: e.originalCurrency || null,
          originalAmount: e.originalAmount != null ? r2(Number(e.originalAmount)) : null,
          exchangeRate: e.exchangeRate != null ? Number(e.exchangeRate) : null,
          narration: humanizeNarration(e.narration),
          runningBalance,
        };
      });

      results.push({
        accountId: account.id,
        accountName: account.accountName,
        phone: account.phone || account.mobile || '',
        address: [account.addressLine1, account.addressLine2, account.city].filter(Boolean).join(', '),
        groupName: account.accountGroup?.groupName || 'Unassigned',
        openingBalance: opening,
        openingBalanceType: opening < 0 ? 'CREDIT' : 'DEBIT',
        statements: mappedStatements,
        totalDebit: r2(totalDebit),
        totalCredit: r2(totalCredit),
        closingBalance: r2(runningBalance),
        closingBalanceType: runningBalance < 0 ? 'CREDIT' : 'DEBIT',
      });
    }

    return Array.isArray(accountId) ? results : (results[0] || null);
  }

  // ─── Trial Balance ──────────────────────────────────────────

  async getTrialBalance(companyId: number, dateStr?: string) {
    const asOfDay = toDayStr(dateStr) || localToday();
    const asOfDate = dayEnd(asOfDay);

    const accounts = await this.loadAccounts(companyId);
    const gl = await this.glTotals(companyId, { lte: asOfDate });

    let ledgerDebit = 0;
    let ledgerCredit = 0;
    let openingDebit = 0;
    let openingCredit = 0;
    let glDebit = 0;
    let glCredit = 0;

    const trialBalanceRows = accounts.map((acc) => {
      const m = gl.get(acc.id) || { dr: 0, cr: 0 };
      const closing = r2(acc.opening + m.dr - m.cr);
      const debit = closing > 0 ? closing : 0;
      const credit = closing < 0 ? -closing : 0;
      ledgerDebit += debit;
      ledgerCredit += credit;
      if (acc.opening > 0) openingDebit += acc.opening;
      else openingCredit += -acc.opening;
      glDebit += m.dr;
      glCredit += m.cr;

      return {
        id: acc.id,
        accountId: acc.id,
        accountName: acc.accountName,
        groupName: acc.groupName,
        nature: acc.nature,
        openingBalance: r2(acc.opening),
        debitAmount: r2(m.dr),
        creditAmount: r2(m.cr),
        debit: r2(debit),
        credit: r2(credit),
        closingBalance: closing,
      };
    });

    // Openings that don't agree (Dr ≠ Cr) are shown on their own line, like Tally's
    // "Difference in opening balances", instead of being hidden or left as a silent gap.
    const openingDifference = r2(openingDebit - openingCredit); // > 0 → Dr openings exceed Cr
    const groups: any[] = [...trialBalanceRows];
    if (Math.abs(openingDifference) >= 0.01) {
      groups.push({
        id: 'opening-difference',
        accountId: null,
        accountName: 'Difference in Opening Balances',
        groupName: 'Difference in Opening Balances',
        nature: openingDifference > 0 ? 'Liabilities' : 'Assets',
        openingBalance: -openingDifference,
        debitAmount: 0,
        creditAmount: 0,
        debit: openingDifference < 0 ? -openingDifference : 0,
        credit: openingDifference > 0 ? openingDifference : 0,
        closingBalance: -openingDifference,
        isOpeningDifference: true,
      });
    }

    const totalDebit = r2(ledgerDebit + (openingDifference < 0 ? -openingDifference : 0));
    const totalCredit = r2(ledgerCredit + (openingDifference > 0 ? openingDifference : 0));
    // What remains after the opening difference: only possible if posted vouchers don't balance.
    const variance = r2(totalDebit - totalCredit);

    const unposted = await this.reconcileLegacyEntries(companyId);

    return {
      asOfDate: asOfDay,
      rows: trialBalanceRows,
      groups,
      grandTotals: { totalDebit, totalCredit },
      totalDebit,
      totalCredit,
      variance,
      ledgerTotalDebit: r2(ledgerDebit),
      ledgerTotalCredit: r2(ledgerCredit),
      ledgerVariance: r2(ledgerDebit - ledgerCredit),
      openingTotalDebit: r2(openingDebit),
      openingTotalCredit: r2(openingCredit),
      openingDifference,
      postingTotalDebit: r2(glDebit),
      postingTotalCredit: r2(glCredit),
      postingDifference: r2(glDebit - glCredit),
      unpostedVoucherCount: unposted.count,
      unpostedVouchers: unposted.vouchers.slice(0, 50),
    };
  }

  // ─── Profit & Loss ──────────────────────────────────────────

  async getProfitLoss(companyId: number, startDateStr?: string, endDateStr?: string) {
    const endDay = toDayStr(endDateStr) || localToday();
    const startDay = toDayStr(startDateStr) || (await this.fyStartFor(companyId, endDay));
    const start = dayStart(startDay);
    const end = dayEnd(endDay);

    const [accounts, gl, stock] = await Promise.all([
      this.loadAccounts(companyId),
      this.glTotals(companyId, { gte: start, lte: end }),
      this.loadStock(companyId),
    ]);

    const plRows: any[] = [];
    for (const acc of accounts) {
      if (acc.side !== 'INCOME' && acc.side !== 'EXPENSE') continue;
      const m = gl.get(acc.id);
      if (!m || (m.dr === 0 && m.cr === 0)) continue;
      const isIncome = acc.side === 'INCOME';
      plRows.push({
        accountId: acc.id,
        accountName: acc.accountName,
        groupName: acc.groupName,
        nature: acc.nature,
        isIncome,
        category: this.plCategory(acc),
        debits: r2(m.dr),
        credits: r2(m.cr),
        netAmount: r2(isIncome ? m.cr - m.dr : m.dr - m.cr),
      });
    }

    const sum = (cat: PlCategory) => r2(plRows.filter((r) => r.category === cat).reduce((s, r) => s + r.netAmount, 0));
    const incomeRows = plRows.filter((r) => r.isIncome);
    const expenseRows = plRows.filter((r) => !r.isIncome);

    const salesIncome = sum('SALES');
    const jobWorkIncome = sum('JOB_INCOME');
    const otherIncome = sum('OTHER_INCOME');
    const purchases = sum('PURCHASES');
    const jobWorkExpense = sum('JOB_EXPENSE');
    const directExpense = sum('DIRECT_EXPENSE');
    const operatingExpense = sum('INDIRECT_EXPENSE');

    const opening = this.openingStockFor(stock, startDay, end);
    const openingStock = opening.total;
    const closingStock = this.stockValueAt(stock, end);

    const totalRevenue = r2(salesIncome + jobWorkIncome);
    const totalCostOfGoods = r2(openingStock + purchases + jobWorkExpense + directExpense - closingStock);
    const grossProfit = r2(totalRevenue - totalCostOfGoods);
    const netProfit = r2(grossProfit - operatingExpense + otherIncome);

    return {
      period: { start: startDay, end: endDay },
      incomeRows,
      expenseRows,
      totalIncome: r2(incomeRows.reduce((s, r) => s + r.netAmount, 0)),
      totalExpenses: r2(expenseRows.reduce((s, r) => s + r.netAmount, 0)),
      netProfitOrLoss: netProfit,
      revenue: {
        sales: salesIncome,
        jobWorkIncome,
        total: totalRevenue,
      },
      costOfGoods: {
        openingStock,
        openingStockCarried: opening.carried,
        openingStockUnposted: opening.unposted,
        purchases,
        jobWorkExpense,
        directExpense,
        closingStock,
        total: totalCostOfGoods,
      },
      stock: { opening: openingStock, closing: closingStock },
      grossProfit,
      expenses: {
        operatingExpense,
        total: operatingExpense,
      },
      otherIncome,
      netProfit,
    };
  }

  // ─── Balance Sheet ──────────────────────────────────────────

  async getBalanceSheet(companyId: number, dateStr?: string) {
    const asOfDay = toDayStr(dateStr) || localToday();
    const fyStart = await this.fyStartFor(companyId, asOfDay);
    const tb = await this.getTrialBalance(companyId, asOfDay);
    const pl = await this.getProfitLoss(companyId, fyStart, asOfDay);
    const accounts = await this.loadAccounts(companyId);
    const accMap = new Map(accounts.map((a) => [a.id, a]));

    const label = (r: any) => `${r.accountName} (${r.groupName})`;
    const line = (name: string, amount: number, extra: Record<string, any> = {}) => ({ name, groupName: name, amount: r2(amount), ...extra });

    const assets: any[] = [];
    const liabilities: any[] = [];
    const capital: any[] = [];

    // P&L ledgers before this financial year (no stock adjustment for prior years).
    const priorPl = await this.glTotals(companyId, { lt: dayStart(fyStart) });
    let earlierProfit = 0;

    for (const r of tb.rows) {
      const acc = accMap.get(r.accountId);
      if (!acc) continue;
      if (acc.side === 'INCOME' || acc.side === 'EXPENSE') {
        const m = priorPl.get(acc.id) || { dr: 0, cr: 0 };
        earlierProfit += -(acc.opening + m.dr - m.cr);
        continue;
      }
      const bal = r.closingBalance; // Dr-positive
      if (Math.abs(bal) < 0.005) continue;
      if (acc.isCapital) {
        capital.push(line(label(r), -bal, { accountId: acc.id, drCr: bal > 0 ? 'Dr' : 'Cr' }));
      } else if (acc.side === 'ASSET') {
        // An asset ledger in credit (e.g. a debtor's advance) is a liability.
        if (bal > 0) assets.push(line(label(r), bal, { accountId: acc.id }));
        else liabilities.push(line(`${label(r)} — credit balance`, -bal, { accountId: acc.id }));
      } else {
        // A liability ledger in debit (e.g. GST input credit) is an asset.
        if (bal < 0) liabilities.push(line(label(r), -bal, { accountId: acc.id }));
        else assets.push(line(`${label(r)} — debit balance`, bal, { accountId: acc.id }));
      }
    }

    const closingStock = pl.costOfGoods.closingStock;
    if (Math.abs(closingStock) >= 0.005) {
      assets.push(line('Closing Stock (Stock-in-Trade, at cost)', closingStock, { isStock: true }));
    }

    earlierProfit = r2(earlierProfit);
    if (Math.abs(earlierProfit) >= 0.005) {
      capital.push(line(earlierProfit >= 0 ? 'Profit & Loss A/c (earlier periods)' : 'Profit & Loss A/c (earlier periods, loss)', earlierProfit));
    }

    const netProfit = pl.netProfit;
    if (Math.abs(netProfit) >= 0.005) {
      capital.push(line(netProfit >= 0 ? 'Current Period Net Profit' : 'Current Period Net Loss', netProfit));
    }

    // Openings that don't agree plus opening stock (which no ledger carries) — the
    // same figure Tally shows as "Difference in opening balances".
    const openingStock = pl.costOfGoods.openingStock;
    const openingDiff = r2(tb.openingDifference + openingStock);
    if (Math.abs(openingDiff) >= 0.005) {
      const nm = Math.abs(openingStock) >= 0.005
        ? `Difference in Opening Balances (incl. opening stock ₹${openingStock.toLocaleString('en-IN', { minimumFractionDigits: 2 })})`
        : 'Difference in Opening Balances';
      capital.push(line(nm, openingDiff, { isOpeningDifference: true }));
    }

    const totalCapital = r2(capital.reduce((s, i) => s + i.amount, 0));
    const totalLiabilities = r2(liabilities.reduce((s, i) => s + i.amount, 0));
    const totalAssets = r2(assets.reduce((s, i) => s + i.amount, 0));
    const totalLiabilitiesAndCapital = r2(totalCapital + totalLiabilities);
    const variance = r2(Math.abs(totalAssets - totalLiabilitiesAndCapital));

    return {
      asOfDate: asOfDay,
      periodStart: fyStart,
      assets,
      liabilities,
      capital,
      totalAssets,
      totalLiabilities,
      totalCapital,
      totalLiabilitiesAndCapital,
      variance,
      isBalanced: variance < 0.01,
      openingDifference: openingDiff,
      profitLossDetails: {
        revenue: { ...pl.revenue },
        costOfGoods: { ...pl.costOfGoods },
        expenses: { ...pl.expenses },
        otherIncome: pl.otherIncome,
        grossProfit: pl.grossProfit,
        netProfit,
      },
    };
  }

  async getOutstanding(companyId: number, type: 'RECEIVABLE' | 'PAYABLE') {
    const isReceivable = type === 'RECEIVABLE';

    // Find all Customer or Supplier accounts
    const targetGroupLower = isReceivable ? 'sundry debtors' : 'sundry creditors';

    const accounts = await this.prisma.account.findMany({
      where: {
        companyId,
        isDeleted: false,
        accountGroup: {
          groupName: { contains: targetGroupLower },
        },
      },
      include: {
        accountGroup: true,
      },
    });

    const accountIds = accounts.map(a => a.id);

    // Fetch all sale / purchase invoices for these accounts
    const invoices = isReceivable
      ? await (this.prisma as any).saleInvoice.findMany({
        where: { companyId, customerId: { in: accountIds }, isDeleted: false },
      })
      : await (this.prisma as any).purchaseInvoice.findMany({
        where: { companyId, supplierId: { in: accountIds }, isDeleted: false },
      });

    const now = new Date();

    const outstandingList = accounts.map((acc) => {
      const partyInvoices = invoices.filter((i: any) => (isReceivable ? i.customerId === acc.id : i.supplierId === acc.id));

      let totalOutstanding = 0;
      const aging = {
        bucket_0_30: 0,
        bucket_31_60: 0,
        bucket_61_90: 0,
        bucket_91_180: 0,
        bucket_181_365: 0,
        bucket_above_365: 0,
      };

      for (const inv of partyInvoices) {
        const amt = Number(inv.outstandingAmount ?? inv.netAmount ?? 0);
        if (amt <= 0) continue;

        totalOutstanding += amt;
        const invDate = new Date(inv.invoiceDate);
        const diffDays = Math.floor((now.getTime() - invDate.getTime()) / (1000 * 3600 * 24));

        if (diffDays <= 30) aging.bucket_0_30 += amt;
        else if (diffDays <= 60) aging.bucket_31_60 += amt;
        else if (diffDays <= 90) aging.bucket_61_90 += amt;
        else if (diffDays <= 180) aging.bucket_91_180 += amt;
        else if (diffDays <= 365) aging.bucket_181_365 += amt;
        else aging.bucket_above_365 += amt;
      }

      return {
        id: acc.id,
        accountName: acc.accountName,
        creditDays: acc.creditDays,
        creditLimit: Number(acc.creditLimit || 0),
        totalOutstanding,
        aging,
      };
    }).filter(a => a.totalOutstanding > 0);

    return outstandingList;
  }

  // ─── Day Book ───────────────────────────────────────────────

  /** Cash / bank ledgers with their buckets and balance before `before`. */
  private async cashBankPosition(companyId: number, before: Date) {
    const accounts = (await this.loadAccounts(companyId)).filter((a) => this.isCashOrBank(a));
    const meta = new Map<number, { isCash: boolean; isUsd: boolean }>();
    const bal = { cashInr: 0, cashUsd: 0, bankInr: 0, bankUsd: 0 };
    const bump = (m: { isCash: boolean; isUsd: boolean }, inr: number, usd: number) => {
      if (m.isCash) {
        if (m.isUsd) bal.cashUsd += usd; else bal.cashInr += inr;
      } else if (m.isUsd) bal.bankUsd += usd; else bal.bankInr += inr;
    };
    for (const a of accounts) {
      const m = { isCash: this.isCash(a), isUsd: this.isUsd(a) };
      meta.set(a.id, m);
      bump(m, a.opening, a.opening);
    }
    const ids = accounts.map((a) => a.id);
    if (ids.length) {
      const prior = await (this.prisma as any).generalLedgerEntry.groupBy({
        by: ['accountId', 'debitCreditType'],
        where: { companyId, accountId: { in: ids }, voucherDate: { lt: before } },
        _sum: { amount: true, originalAmount: true },
      });
      for (const p of prior as any[]) {
        const m = meta.get(p.accountId);
        if (!m) continue;
        const sign = p.debitCreditType === 'DEBIT' ? 1 : -1;
        const inr = Number(p._sum?.amount || 0);
        const usd = p._sum?.originalAmount != null ? Number(p._sum.originalAmount) : inr;
        bump(m, sign * inr, sign * usd);
      }
    }
    return { meta, bal, ids };
  }

  async getDayBookSummary(companyId: number, dateStr: string) {
    const day = toDayStr(dateStr) || localToday();
    const start = dayStart(day);
    const end = dayEnd(day);

    const { meta, bal } = await this.cashBankPosition(companyId, start);
    const opening = { ...bal };
    const closing = { ...bal };

    // Every voucher of the day, not just the cash / bank side.
    const entries = await (this.prisma as any).generalLedgerEntry.findMany({
      where: { companyId, voucherDate: { gte: start, lte: end } },
      include: { account: { select: { accountName: true } } },
      orderBy: [{ id: 'asc' }],
    });
    const refs = await this.resolveVoucherRefs(companyId, entries);

    let dayTotalReceiptsInr = 0;
    let dayTotalPaymentsInr = 0;
    let dayDebit = 0;
    let dayCredit = 0;
    const vouchers = new Set<string>();

    const mappedEntries = entries.map((e: any) => {
      const amtInr = r2(Number(e.amount));
      const amtUsd = e.originalAmount != null ? Number(e.originalAmount) : amtInr;
      const isDebit = e.debitCreditType === 'DEBIT';
      vouchers.add(`${e.sourceVoucherType}:${e.sourceVoucherId}`);
      if (isDebit) dayDebit += amtInr; else dayCredit += amtInr;

      const m = meta.get(e.accountId);
      if (m) {
        if (isDebit) dayTotalReceiptsInr += amtInr; else dayTotalPaymentsInr += amtInr;
        const sign = isDebit ? 1 : -1;
        if (m.isCash) {
          if (m.isUsd) closing.cashUsd += sign * amtUsd; else closing.cashInr += sign * amtInr;
        } else if (m.isUsd) closing.bankUsd += sign * amtUsd; else closing.bankInr += sign * amtInr;
      }

      return {
        id: e.id,
        voucherDate: day,
        voucherType: voucherTypeLabel(e.sourceVoucherType),
        voucherTypeCode: e.sourceVoucherType,
        voucherId: e.sourceVoucherId,
        voucherNumber: this.refFor(e, refs) || `#${e.sourceVoucherId}`,
        accountName: e.account?.accountName || '—',
        isCashBank: !!m,
        debitCredit: e.debitCreditType,
        debitCreditType: e.debitCreditType,
        amount: amtInr,
        originalAmount: r2(amtUsd),
        originalCurrency: e.originalCurrency || 'INR',
        exchangeRate: e.exchangeRate != null ? Number(e.exchangeRate) : 1,
        narration: humanizeNarration(e.narration),
      };
    });

    return {
      dateStr: day,
      voucherCount: vouchers.size,
      openingCash: r2(opening.cashInr),
      openingCashInr: r2(opening.cashInr),
      openingCashUsd: r2(opening.cashUsd),
      openingBank: r2(opening.bankInr),
      openingBankInr: r2(opening.bankInr),
      openingBankUsd: r2(opening.bankUsd),
      totalReceipts: r2(dayTotalReceiptsInr),
      totalPayments: r2(dayTotalPaymentsInr),
      totalDebit: r2(dayDebit),
      totalCredit: r2(dayCredit),
      closingCash: r2(closing.cashInr),
      closingCashInr: r2(closing.cashInr),
      closingCashUsd: r2(closing.cashUsd),
      closingBank: r2(closing.bankInr),
      closingBankInr: r2(closing.bankInr),
      closingBankUsd: r2(closing.bankUsd),
      entries: mappedEntries,
      transactions: mappedEntries,
    };
  }

  async getDayBookDatesList(companyId: number, startDateStr?: string, endDateStr?: string) {
    const endDay = toDayStr(endDateStr) || localToday();
    const startDay = toDayStr(startDateStr) || addDays(endDay, -30);
    const start = dayStart(startDay);
    const end = dayEnd(endDay);

    const { meta, bal, ids } = await this.cashBankPosition(companyId, start);

    // Distinct vouchers per day across all ledgers.
    const voucherRows = await (this.prisma as any).generalLedgerEntry.groupBy({
      by: ['voucherDate', 'sourceVoucherType', 'sourceVoucherId'],
      where: { companyId, voucherDate: { gte: start, lte: end } },
    });

    const cashRows = ids.length
      ? await (this.prisma as any).generalLedgerEntry.findMany({
        where: { companyId, accountId: { in: ids }, voucherDate: { gte: start, lte: end } },
        select: { accountId: true, voucherDate: true, debitCreditType: true, amount: true, originalAmount: true },
      })
      : [];

    const dailyMap = new Map<string, { cashInr: number; cashUsd: number; bankInr: number; bankUsd: number; count: number }>();
    const dayOf = (d: any) => new Date(d).toISOString().slice(0, 10);
    const getDay = (k: string) => {
      if (!dailyMap.has(k)) dailyMap.set(k, { cashInr: 0, cashUsd: 0, bankInr: 0, bankUsd: 0, count: 0 });
      return dailyMap.get(k)!;
    };

    for (const v of voucherRows as any[]) getDay(dayOf(v.voucherDate)).count += 1;

    for (const e of cashRows as any[]) {
      const m = meta.get(e.accountId);
      if (!m) continue;
      const d = getDay(dayOf(e.voucherDate));
      const sign = e.debitCreditType === 'DEBIT' ? 1 : -1;
      const inr = Number(e.amount || 0);
      const usd = e.originalAmount != null ? Number(e.originalAmount) : inr;
      if (m.isCash) {
        if (m.isUsd) d.cashUsd += sign * usd; else d.cashInr += sign * inr;
      } else if (m.isUsd) d.bankUsd += sign * usd; else d.bankInr += sign * inr;
    }

    const cur = { ...bal };
    const results = [];
    for (const dStr of Array.from(dailyMap.keys()).sort()) {
      const d = dailyMap.get(dStr)!;
      const open = { ...cur };
      cur.cashInr += d.cashInr;
      cur.cashUsd += d.cashUsd;
      cur.bankInr += d.bankInr;
      cur.bankUsd += d.bankUsd;
      results.push({
        dateStr: dStr,
        transactionCount: d.count,
        openingCash: r2(open.cashInr),
        openingCashInr: r2(open.cashInr),
        openingCashUsd: r2(open.cashUsd),
        openingBank: r2(open.bankInr),
        openingBankInr: r2(open.bankInr),
        openingBankUsd: r2(open.bankUsd),
        closingCash: r2(cur.cashInr),
        closingCashInr: r2(cur.cashInr),
        closingCashUsd: r2(cur.cashUsd),
        closingBank: r2(cur.bankInr),
        closingBankInr: r2(cur.bankInr),
        closingBankUsd: r2(cur.bankUsd),
      });
    }

    return results.reverse();
  }

  // ─── Cash Flow ──────────────────────────────────────────────

  async getCashFlow(companyId: number, startDateStr?: string, endDateStr?: string) {
    const endDay = toDayStr(endDateStr) || localToday();
    const startDay = toDayStr(startDateStr) || (await this.fyStartFor(companyId, endDay));
    const start = dayStart(startDay);
    const end = dayEnd(endDay);

    const cashAccounts = (await this.loadAccounts(companyId)).filter((a) => this.isCashOrBank(a));
    const cashAccountIds = cashAccounts.map((a) => a.id);

    let openingCashBalance = cashAccounts.reduce((s, a) => s + a.opening, 0);
    const prior = await this.glTotals(companyId, { lt: start }, cashAccountIds);
    for (const rec of prior.values()) openingCashBalance += rec.dr - rec.cr;

    // Entries dated before the period but entered after it began change the
    // opening balance; list them instead of shifting the opening silently.
    const backdated = cashAccountIds.length
      ? await (this.prisma as any).generalLedgerEntry.findMany({
        where: { companyId, accountId: { in: cashAccountIds }, voucherDate: { lt: start }, createdAt: { gte: start } },
        orderBy: [{ voucherDate: 'asc' }, { id: 'asc' }],
      })
      : [];

    const glEntries = cashAccountIds.length
      ? await (this.prisma as any).generalLedgerEntry.findMany({
        where: { companyId, accountId: { in: cashAccountIds }, voucherDate: { gte: start, lte: end } },
        orderBy: [{ voucherDate: 'asc' }, { id: 'asc' }],
      })
      : [];
    const refs = await this.resolveVoucherRefs(companyId, [...glEntries, ...backdated]);

    let operatingInflow = 0;
    let operatingOutflow = 0;
    let investingInflow = 0;
    let investingOutflow = 0;
    let financingInflow = 0;
    let financingOutflow = 0;

    const details: Array<{ date: string; category: 'OPERATING' | 'INVESTING' | 'FINANCING'; description: string; amount: number; voucherType: string; voucherTypeLabel: string; reference: string | null }> = [];

    // Loans given (and their recovery) are investing flows; loans taken and
    // their repayment are financing (LOAN-05).
    const loanIds = Array.from(new Set(
      (glEntries as any[]).filter((e) => e.sourceVoucherType === 'LOAN_VOUCHER' && e.sourceVoucherId).map((e) => Number(e.sourceVoucherId)),
    ));
    const givenLoanIds = new Set<number>(
      loanIds.length
        ? (await (this.prisma as any).loan.findMany({ where: { companyId, id: { in: loanIds }, loanType: 'GIVEN' }, select: { id: true } })).map((l: any) => Number(l.id))
        : [],
    );

    for (const entry of glEntries) {
      const amt = Number(entry.amount || 0);
      const isDebit = entry.debitCreditType === 'DEBIT'; // inflow to cash / bank
      const vType = String(entry.sourceVoucherType || '');

      let category: 'OPERATING' | 'INVESTING' | 'FINANCING' = 'OPERATING';
      if (vType === 'LOAN_VOUCHER' && givenLoanIds.has(Number(entry.sourceVoucherId))) {
        category = 'INVESTING';
        if (isDebit) investingInflow += amt; else investingOutflow += amt;
      } else if (vType === 'LOAN_VOUCHER' || vType.includes('CAPITAL')) {
        category = 'FINANCING';
        if (isDebit) financingInflow += amt; else financingOutflow += amt;
      } else if (vType.includes('ASSET') || vType.includes('INVEST')) {
        category = 'INVESTING';
        if (isDebit) investingInflow += amt; else investingOutflow += amt;
      } else if (isDebit) operatingInflow += amt;
      else operatingOutflow += amt;

      const ref = this.refFor(entry, refs);
      details.push({
        date: new Date(entry.voucherDate).toISOString().slice(0, 10),
        category,
        description: humanizeNarration(entry.narration) || `${voucherTypeLabel(vType)}${ref ? ` ${ref}` : ''}`,
        amount: r2(isDebit ? amt : -amt),
        voucherType: vType,
        voucherTypeLabel: voucherTypeLabel(vType),
        reference: ref,
      });
    }

    const netOperating = operatingInflow - operatingOutflow;
    const netInvesting = investingInflow - investingOutflow;
    const netFinancing = financingInflow - financingOutflow;
    const netChange = r2(netOperating + netInvesting + netFinancing);
    const openingCash = r2(openingCashBalance);
    const closingCash = r2(openingCash + netChange);

    return {
      period: { start: startDay, end: endDay },
      openingCash,
      openingCashBalance: openingCash,
      operating: { inflow: r2(operatingInflow), outflow: r2(operatingOutflow), net: r2(netOperating) },
      investing: { inflow: r2(investingInflow), outflow: r2(investingOutflow), net: r2(netInvesting) },
      financing: { inflow: r2(financingInflow), outflow: r2(financingOutflow), net: r2(netFinancing) },
      netChange,
      netCashChange: netChange,
      closingCash,
      closingCashBalance: closingCash,
      details,
      backdatedEntries: (backdated as any[]).map((e) => ({
        date: new Date(e.voucherDate).toISOString().slice(0, 10),
        enteredOn: new Date(e.createdAt).toISOString().slice(0, 10),
        voucherTypeLabel: voucherTypeLabel(e.sourceVoucherType),
        reference: this.refFor(e, refs),
        amount: r2(e.debitCreditType === 'DEBIT' ? Number(e.amount) : -Number(e.amount)),
      })),
    };
  }

  // ─── Fund Flow ──────────────────────────────────────────────

  private isWorkingCapital(a: AcctInfo): boolean {
    if (a.isCapital) return false;
    if (a.side === 'ASSET') {
      if (this.chainHas(a, 'fixed asset', 'investment')) return false;
      return this.chainHas(a, 'current asset', 'debtor', 'cash', 'bank', 'stock', 'deposit', 'advance');
    }
    if (a.side === 'LIABILITY') {
      if (this.chainHas(a, 'loan', 'secured', 'unsecured')) return false;
      return this.chainHas(a, 'current liabilit', 'creditor', 'duties', 'tax', 'provision', 'broker', 'job worker', 'suspense', 'payable');
    }
    return false;
  }

  async getFundFlow(companyId: number, startDateStr?: string, endDateStr?: string) {
    const endDay = toDayStr(endDateStr) || localToday();
    const startDay = toDayStr(startDateStr) || (await this.fyStartFor(companyId, endDay));
    const start = dayStart(startDay);
    const end = dayEnd(endDay);

    const pl = await this.getProfitLoss(companyId, startDay, endDay);
    const netProfit = pl.netProfit;

    const accounts = await this.loadAccounts(companyId);
    const prior = await this.glTotals(companyId, { lt: start });
    const period = await this.glTotals(companyId, { gte: start, lte: end });

    let openingCA = 0;
    let closingCA = 0;
    let openingCL = 0;
    let closingCL = 0;

    const drCr = (v: number) => (v < 0 ? 'Cr' : 'Dr');
    const wcDetails: any[] = [];
    const sources: Array<{ description: string; amount: number }> = [];
    const applications: Array<{ description: string; amount: number }> = [];

    for (const acc of accounts) {
      if (acc.side === 'INCOME' || acc.side === 'EXPENSE') continue;
      const p = prior.get(acc.id) || { dr: 0, cr: 0 };
      const m = period.get(acc.id) || { dr: 0, cr: 0 };
      const openingBal = r2(acc.opening + p.dr - p.cr); // Dr-positive
      const closingBal = r2(openingBal + m.dr - m.cr);

      if (this.isWorkingCapital(acc)) {
        // A debit balance is a current asset, a credit balance a current liability,
        // whatever the ledger's group (e.g. GST input credit, customer advances).
        if (openingBal > 0) openingCA += openingBal; else openingCL += -openingBal;
        if (closingBal > 0) closingCA += closingBal; else closingCL += -closingBal;
        if (Math.abs(openingBal) >= 0.005 || Math.abs(closingBal) >= 0.005) {
          wcDetails.push({
            accountName: acc.accountName,
            groupName: acc.groupName,
            opening: Math.abs(openingBal),
            closing: Math.abs(closingBal),
            openingDrCr: drCr(openingBal),
            closingDrCr: drCr(closingBal),
            openingBalance: openingBal,
            closingBalance: closingBal,
            type: acc.side === 'ASSET' ? 'ASSET' : 'LIABILITY',
          });
        }
        continue;
      }

      // Non-current items: their movement in the period is a source or an application.
      const change = r2(closingBal - openingBal); // > 0 → more debit
      if (Math.abs(change) < 0.005) continue;
      if (acc.side === 'ASSET' && !acc.isCapital) {
        if (change > 0) applications.push({ description: `Purchase / increase of ${acc.accountName}`, amount: change });
        else sources.push({ description: `Sale / reduction of ${acc.accountName}`, amount: -change });
      } else if (change < 0) {
        sources.push({ description: `${acc.isCapital ? 'Capital introduced' : 'Increase in'} — ${acc.accountName}`, amount: -change });
      } else {
        applications.push({ description: `${acc.isCapital ? 'Drawings / capital withdrawn' : 'Repayment / decrease of'} — ${acc.accountName}`, amount: change });
      }
    }

    // Stock in trade is part of current assets.
    const openingStock = pl.costOfGoods.openingStock;
    const closingStock = pl.costOfGoods.closingStock;
    openingCA += openingStock;
    closingCA += closingStock;
    if (Math.abs(openingStock) >= 0.005 || Math.abs(closingStock) >= 0.005) {
      wcDetails.unshift({
        accountName: 'Stock-in-Trade (at cost)',
        groupName: 'Current Assets',
        opening: openingStock,
        closing: closingStock,
        openingDrCr: 'Dr',
        closingDrCr: 'Dr',
        openingBalance: openingStock,
        closingBalance: closingStock,
        type: 'ASSET',
        isStock: true,
      });
    }

    const openingWorkingCapital = r2(openingCA - openingCL);
    const closingWorkingCapital = r2(closingCA - closingCL);
    const wcChange = r2(closingWorkingCapital - openingWorkingCapital);

    if (netProfit > 0) sources.unshift({ description: 'Funds from Operations (Net Profit)', amount: r2(netProfit) });
    else if (netProfit < 0) applications.unshift({ description: 'Funds lost in Operations (Net Loss)', amount: r2(-netProfit) });

    if (wcChange < 0) sources.push({ description: 'Decrease in Working Capital', amount: r2(-wcChange) });
    else if (wcChange > 0) applications.push({ description: 'Increase in Working Capital', amount: wcChange });

    const sourcesTotal = r2(sources.reduce((s, i) => s + i.amount, 0));
    const applicationsTotal = r2(applications.reduce((s, i) => s + i.amount, 0));
    const difference = r2(sourcesTotal - applicationsTotal);

    return {
      period: { start: startDay, end: endDay },
      workingCapital: {
        openingCurrentAssets: r2(openingCA),
        closingCurrentAssets: r2(closingCA),
        openingCurrentLiabilities: r2(openingCL),
        closingCurrentLiabilities: r2(closingCL),
        openingWorkingCapital,
        closingWorkingCapital,
        start: openingWorkingCapital,
        end: closingWorkingCapital,
        change: wcChange,
        details: wcDetails,
      },
      netProfit,
      sources,
      applications,
      uses: applications,
      sourcesTotal,
      applicationsTotal,
      totalSources: sourcesTotal,
      totalUses: applicationsTotal,
      difference,
      isBalanced: Math.abs(difference) < 0.01,
    };
  }
}
