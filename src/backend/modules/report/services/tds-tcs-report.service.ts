// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — TDS & TCS Report Sub-Service
//
// TDS register = purchase bills (section 194Q deductible value, signed and in
// INR) + TDS actually deducted through other vouchers, read from the posted
// TDS ledger lines (Journal Vouchers, payments). TDS-01: the JV TDS used to be
// ignored, so "Total TDS Deducted" showed ₹0.
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { POSTED_INVOICE_STATUSES, r2, docRate, saleSign, purchaseSign, headerTaxable, isForeignParty } from './report-helpers';

const TCS_SECTION_DEFAULT = '206C(1H)';
const TDS_SECTION_PURCHASE = '194Q';

/** A ledger that holds TDS deducted (e.g. "TDS Payable"), not TCS and not TDS receivable. */
function isTdsLedgerName(name: string): boolean {
  const n = String(name || '');
  return /\bTDS\b/i.test(n) && !/\bTCS\b/i.test(n) && !/receivable/i.test(n);
}

function parseNarration(narration: any): any {
  if (!narration || typeof narration !== 'string') return null;
  try {
    const parsed = JSON.parse(narration);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

@Injectable()
export class TdsTcsReportService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  private dateFilter(startDate?: string, endDate?: string) {
    if (!startDate && !endDate) return undefined;
    const f: any = {};
    if (startDate) f.gte = new Date(startDate);
    if (endDate) f.lte = new Date(endDate);
    return f;
  }

  /** Purchase bills: 194Q deductible value, returns and credit notes negative, USD converted. */
  private async purchaseTdsRows(companyId: number, startDate?: string, endDate?: string) {
    const where: any = { companyId, isDeleted: false, status: { in: POSTED_INVOICE_STATUSES } };
    const df = this.dateFilter(startDate, endDate);
    if (df) where.invoiceDate = df;

    const invoices = await (this.prisma as any).purchaseInvoice.findMany({
      where,
      include: { supplier: true },
      orderBy: { invoiceDate: 'asc' },
    });

    return invoices
      // 194Q applies to purchases from resident sellers only.
      .filter((inv: any) => !isForeignParty(inv.supplier) && (Number(inv.totalTds || 0) > 0 || inv.tdsApplicable))
      .map((inv: any) => {
        const sign = purchaseSign(inv.invoiceType);
        const rate = docRate(inv);
        const taxable = r2(sign * headerTaxable(inv) * rate);
        const tdsAmt = r2(sign * Number(inv.totalTds || 0) * rate);
        const section = inv.tdsSection || TDS_SECTION_PURCHASE;
        const tdsRate = Number(inv.tdsRate || 0) || (section === TDS_SECTION_PURCHASE ? 0.1 : 0);
        const panVal = inv.supplier?.panNumber || '—';
        const net = r2(sign * Number(inv.netAmount || 0) * rate);
        return {
          id: `PI-${inv.id}`,
          source: 'PURCHASE',
          sourceType: 'PURCHASE',
          voucherNumber: inv.voucherNumber || inv.billNumber || '—',
          billNumber: inv.billNumber || inv.voucherNumber || '—',
          date: inv.invoiceDate,
          invoiceDate: inv.invoiceDate,
          partyName: inv.supplier?.accountName || '—',
          supplierName: inv.supplier?.accountName || '—',
          pan: panVal,
          panNumber: panVal,
          tdsSection: section,
          tdsPct: tdsRate,
          tdsRate,
          taxableValue: taxable,
          deductibleValue: taxable,
          tdsDeducted: tdsAmt,
          tdsAmount: tdsAmt,
          netAmount: r2(net - tdsAmt),
          netPayment: r2(net - tdsAmt),
        };
      });
  }

  /**
   * TDS deducted outside purchase bills: credits to a TDS ledger (posted JV or
   * payment lines), plus older JVs that only recorded the TDS % in their
   * narration without posting a TDS line.
   */
  private async ledgerTdsRows(companyId: number, startDate?: string, endDate?: string) {
    const accounts: any[] = await this.prisma.account.findMany({
      where: { companyId, isDeleted: false },
      select: { id: true, accountName: true, panNumber: true, tdsLedgerId: true, tdsPct: true, accountGroup: { select: { groupName: true } } },
    });
    const accById = new Map<number, any>(accounts.map((a) => [a.id, a]));
    const tdsIds = new Set<number>(accounts.filter((a) => isTdsLedgerName(a.accountName)).map((a) => a.id));
    for (const a of accounts) {
      if (a.tdsLedgerId && accById.has(a.tdsLedgerId) && !/\bTCS\b/i.test(accById.get(a.tdsLedgerId).accountName)) {
        tdsIds.add(a.tdsLedgerId);
      }
    }
    const isPartyAccount = (id: number) => {
      const g = String(accById.get(id)?.accountGroup?.groupName || '').toLowerCase();
      return g.includes('debtor') || g.includes('creditor');
    };

    const df = this.dateFilter(startDate, endDate);
    const rows: any[] = [];
    const coveredJvIds = new Set<number>();

    if (tdsIds.size > 0) {
      const glWhere: any = {
        companyId,
        accountId: { in: Array.from(tdsIds) },
        debitCreditType: 'CREDIT',
        // Purchase-bill TDS is already shown on the bill row above.
        sourceVoucherType: { notIn: ['PURCHASE_INVOICE', 'PURCHASE_RETURN', 'PURCHASE_DEBIT_NOTE'] },
      };
      if (df) glWhere.voucherDate = df;
      const credits: any[] = await this.prisma.generalLedgerEntry.findMany({ where: glWhere, orderBy: { voucherDate: 'asc' } });

      // Group by source voucher.
      const bySource = new Map<string, any[]>();
      for (const e of credits) {
        const k = `${e.sourceVoucherType}:${e.sourceVoucherId}`;
        if (!bySource.has(k)) bySource.set(k, []);
        bySource.get(k)!.push(e);
      }

      for (const [key, entries] of bySource) {
        const [srcType, srcIdStr] = key.split(':');
        const srcId = Number(srcIdStr);
        const tdsAmt = r2(entries.reduce((s, e) => s + Number(e.amount || 0), 0));
        let partyId: number | null = null;
        let deductible: number | null = null;
        let section = '—';
        let pct = 0;
        let voucherNumber = entries[0].sourceBillNumber || '—';
        // Cash/Bank and Job Work TDS are listed from their own vouchers (see cashBankTdsRows / jobWorkTdsRows).
        if (srcType.startsWith('CASH_') || srcType.startsWith('BANK_') || srcType.startsWith('JOB_')) continue;


        if (srcType === 'JOURNAL_VOUCHER') {
          coveredJvIds.add(srcId);
          const jv: any = await this.prisma.journalVoucher.findUnique({ where: { id: srcId }, include: { lines: true } });
          if (jv && !jv.isDeleted) {
            voucherNumber = jv.voucherNumber;
            const nar = parseNarration(jv.narration);
            if (nar?.tdsSection) section = String(nar.tdsSection);
            const others = (jv.lines || []).filter((l: any) => !tdsIds.has(l.accountId));
            const partyLine =
              others.find((l: any) => isPartyAccount(l.accountId)) ||
              others.find((l: any) => l.debitCreditType === 'CREDIT') ||
              others[0];
            partyId = partyLine?.accountId ?? null;
            const narPct = Number(nar?.tdsPct ?? nar?.tdsRate ?? 0);
            pct = narPct > 0 ? narPct : Number(accById.get(partyId as number)?.tdsPct || 0);
            const expenseDebits = others
              .filter((l: any) => l.debitCreditType === 'DEBIT' && !isPartyAccount(l.accountId))
              .reduce((s: number, l: any) => s + Number(l.amount || 0), 0);
            deductible = expenseDebits > 0 ? r2(expenseDebits) : pct > 0 ? r2((tdsAmt * 100) / pct) : null;
          } else if (jv?.isDeleted) {
            continue;
          }
        }

        const party = partyId != null ? accById.get(partyId) : null;
        if (!pct && deductible) pct = r2((tdsAmt * 100) / deductible);
        rows.push({
          id: `GL-${key}`,
          source: srcType,
          voucherNumber,
          billNumber: voucherNumber,
          date: entries[0].voucherDate,
          invoiceDate: entries[0].voucherDate,
          partyName: party?.accountName || '—',
          supplierName: party?.accountName || '—',
          pan: party?.panNumber || '—',
          panNumber: party?.panNumber || '—',
          tdsSection: section,
          tdsPct: pct,
          tdsRate: pct,
          taxableValue: deductible ?? 0,
          deductibleValue: deductible ?? 0,
          tdsDeducted: tdsAmt,
          tdsAmount: tdsAmt,
          netAmount: deductible != null ? r2(deductible - tdsAmt) : 0,
          netPayment: deductible != null ? r2(deductible - tdsAmt) : 0,
        });
      }
    }

    // Older JVs: the TDS % was only written into the narration JSON.
    const jvWhere: any = { companyId, isDeleted: false, status: 'POSTED' };
    if (df) jvWhere.voucherDate = df;
    const jvs: any[] = await this.prisma.journalVoucher.findMany({ where: jvWhere, include: { lines: true }, orderBy: { voucherDate: 'asc' } });
    for (const jv of jvs) {
      if (coveredJvIds.has(jv.id)) continue;
      if ((jv.lines || []).some((l: any) => tdsIds.has(l.accountId))) continue;
      const nar = parseNarration(jv.narration);
      if (!nar) continue;
      const base = Number(jv.totalDebit || 0);
      const explicitAmt = Number(nar.tdsAmount ?? nar.tdsAmt ?? 0);
      const pct = Number(nar.tdsPct ?? nar.tds ?? 0);
      const tdsAmt = explicitAmt > 0 ? r2(explicitAmt) : pct > 0 ? r2((base * pct) / 100) : 0;
      if (tdsAmt <= 0) continue;
      const lines = jv.lines || [];
      const partyLine =
        lines.find((l: any) => isPartyAccount(l.accountId)) ||
        lines.find((l: any) => l.debitCreditType === 'CREDIT') ||
        lines[0];
      const party = partyLine ? accById.get(partyLine.accountId) : null;
      rows.push({
        id: `JV-${jv.id}`,
        source: 'JOURNAL_VOUCHER',
        voucherNumber: jv.voucherNumber,
        billNumber: jv.voucherNumber,
        date: jv.voucherDate,
        invoiceDate: jv.voucherDate,
        partyName: party?.accountName || '—',
        supplierName: party?.accountName || '—',
        pan: party?.panNumber || '—',
        panNumber: party?.panNumber || '—',
        tdsSection: nar.tdsSection ? String(nar.tdsSection) : '—',
        tdsPct: pct > 0 ? pct : base > 0 ? r2((tdsAmt * 100) / base) : 0,
        tdsRate: pct > 0 ? pct : base > 0 ? r2((tdsAmt * 100) / base) : 0,
        taxableValue: r2(base),
        deductibleValue: r2(base),
        tdsDeducted: tdsAmt,
        tdsAmount: tdsAmt,
        netAmount: r2(base - tdsAmt),
        netPayment: r2(base - tdsAmt),
      });
    }

    return rows;
  }

  /** Job Work vouchers with contractor TDS (Sec 194C). */
  private async jobWorkTdsRows(companyId: number, startDate?: string, endDate?: string) {
    const where: any = { companyId, isDeleted: false, contractorTdsAmount: { gt: 0 } };
    const df = this.dateFilter(startDate, endDate);
    if (df) where.voucherDate = df;
    const jobVouchers: any[] = await (this.prisma as any).jobVoucher.findMany({
      where,
      include: { subcontractorParty: true, additionalCharges: true },
      orderBy: { voucherDate: 'asc' },
    });
    return jobVouchers.map((jv: any) => {
      // 194C is deducted on the contractor's charges: the base job rate plus vendor-side
      // extra charges (GST excluded), converted to INR for USD tickets.
      const rate = docRate(jv);
      const base = (Number(jv.inwardRoughCarats || 0) * Number(jv.contractorExpenseRate || 0)) || Number(jv.contractorExpenseTotal || 0);
      const vendorExtras = (jv.additionalCharges || [])
        .filter((c: any) => c.chargeTarget === 'VENDOR' || c.chargeTarget === 'BOTH')
        .reduce((t: number, c: any) => t + (Number(c.amount) || 0), 0);
      const taxable = r2((base + vendorExtras) * rate);
      const tdsRate = Number(jv.contractorTdsRate || 1);
      const tdsAmt = r2(Number(jv.contractorTdsAmount || 0) * rate);
      const panVal = jv.subcontractorParty?.panNumber || '—';
      return {
        id: `JW-${jv.id}`,
        source: 'JOB_WORK',
        sourceType: 'JOB_WORK',
        voucherNumber: jv.voucherNumber || '—',
        billNumber: jv.voucherNumber || '—',
        date: jv.voucherDate,
        invoiceDate: jv.voucherDate,
        partyName: jv.subcontractorParty?.accountName || '—',
        supplierName: jv.subcontractorParty?.accountName || '—',
        pan: panVal,
        panNumber: panVal,
        tdsSection: jv.contractorTdsSection || '194C',
        tdsPct: tdsRate,
        tdsRate,
        taxableValue: taxable,
        deductibleValue: taxable,
        tdsDeducted: tdsAmt,
        tdsAmount: tdsAmt,
        netAmount: Math.max(0, r2(taxable - tdsAmt)),
        netPayment: Math.max(0, r2(taxable - tdsAmt)),
      };
    });
  }

  /** Cash & Bank vouchers that deducted TDS, in INR. */
  private async cashBankTdsRows(companyId: number, startDate?: string, endDate?: string) {
    const where: any = { companyId, isDeleted: false, tdsAmount: { gt: 0 } };
    const df = this.dateFilter(startDate, endDate);
    if (df) where.voucherDate = df;
    const vouchers: any[] = await (this.prisma as any).cashBankVoucher.findMany({
      where,
      include: { party: true },
      orderBy: { voucherDate: 'asc' },
    });
    return vouchers.map((cb: any) => {
      const rate = docRate(cb);
      const tdsAmt = r2(Number(cb.tdsAmount || 0) * rate);
      const taxable = r2(Number(cb.grossSettlementAmount || (Number(cb.amount) + Number(cb.tdsAmount))) * rate);
      const panVal = cb.party?.panNumber || '—';
      return {
        id: `CB-${cb.id}`,
        source: 'CASH_BANK',
        sourceType: 'CASH_BANK',
        voucherNumber: cb.voucherNumber || '—',
        billNumber: cb.referenceBillNo || cb.voucherNumber || '—',
        date: cb.voucherDate,
        invoiceDate: cb.voucherDate,
        partyName: cb.party?.accountName || '—',
        supplierName: cb.party?.accountName || '—',
        pan: panVal,
        panNumber: panVal,
        tdsSection: cb.tdsSection || '194C',
        tdsPct: Number(cb.tdsRate || 0),
        tdsRate: Number(cb.tdsRate || 0),
        taxableValue: taxable,
        deductibleValue: taxable,
        tdsDeducted: tdsAmt,
        tdsAmount: tdsAmt,
        netAmount: r2(Number(cb.amount || 0) * rate),
        netPayment: r2(Number(cb.amount || 0) * rate),
      };
    });
  }

  async getTdsRegister(companyId: number, startDate?: string, endDate?: string) {
    const [purchaseRows, ledgerRows, jobRows, cbRows] = await Promise.all([
      this.purchaseTdsRows(companyId, startDate, endDate),
      this.ledgerTdsRows(companyId, startDate, endDate),
      this.jobWorkTdsRows(companyId, startDate, endDate),
      this.cashBankTdsRows(companyId, startDate, endDate),
    ]);
    return [...purchaseRows, ...ledgerRows, ...jobRows, ...cbRows].sort(
      (a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );
  }

  async getTcsRegister(companyId: number, startDate?: string, endDate?: string) {
    const where: any = { companyId, isDeleted: false, status: { in: POSTED_INVOICE_STATUSES } };
    const df = this.dateFilter(startDate, endDate);
    if (df) where.invoiceDate = df;

    const invoices = await (this.prisma as any).saleInvoice.findMany({
      where,
      include: { customer: true },
      orderBy: { invoiceDate: 'asc' },
    });

    return invoices
      // TCS under 206C(1H) does not apply to exports.
      .filter((inv: any) => !isForeignParty(inv.customer) && (Number(inv.totalTcs || 0) > 0 || inv.tcsApplicable))
      .map((inv: any) => {
        const sign = saleSign(inv.invoiceType);
        const rate = docRate(inv);
        // TCS under 206C(1H) is collected on the sale consideration including GST.
        const gst =
          Number(inv.totalCgst || 0) + Number(inv.totalSgst || 0) + Number(inv.totalIgst || 0) + Number(inv.totalCess || 0);
        const taxable = r2(sign * (headerTaxable(inv) + gst) * rate);
        const section = inv.tcsSection || TCS_SECTION_DEFAULT;
        const tcsRate = Number(inv.tcsRate || 0) || (section === TCS_SECTION_DEFAULT ? 0.1 : 0);
        const tcsAmt = r2(sign * Number(inv.totalTcs || 0) * rate);
        const panVal = inv.customer?.panNumber || '—';
        const total = r2(sign * Number(inv.netAmount || 0) * rate);

        return {
          id: inv.id,
          voucherNumber: inv.voucherNumber || inv.billNumber || '—',
          billNumber: inv.billNumber || inv.voucherNumber || '—',
          date: inv.invoiceDate,
          invoiceDate: inv.invoiceDate,
          partyName: inv.customer?.accountName || '—',
          customerName: inv.customer?.accountName || '—',
          pan: panVal,
          panNumber: panVal,
          tcsSection: section,
          tcsPct: tcsRate,
          tcsRate: tcsRate,
          taxableValue: taxable,
          tcsCollected: tcsAmt,
          tcsAmount: tcsAmt,
          netAmount: total,
          invoiceTotal: total,
        };
      });
  }

  async getTdsTcsDashboard(companyId: number, startDate?: string, endDate?: string) {
    const tdsList = await this.getTdsRegister(companyId, startDate, endDate);
    const tcsList = await this.getTcsRegister(companyId, startDate, endDate);

    const totalTdsDeducted = tdsList.reduce((s: number, r: any) => s + r.tdsDeducted, 0);
    const totalTdsTaxable = tdsList.reduce((s: number, r: any) => s + r.taxableValue, 0);
    const totalTcsCollected = tcsList.reduce((s: number, r: any) => s + r.tcsCollected, 0);
    const totalTcsTaxable = tcsList.reduce((s: number, r: any) => s + r.taxableValue, 0);

    // Group by section
    const tdsBySection: Record<string, { section: string; count: number; taxable: number; tds: number }> = {};
    for (const r of tdsList) {
      const sec = r.tdsSection || '—';
      if (!tdsBySection[sec]) tdsBySection[sec] = { section: sec, count: 0, taxable: 0, tds: 0 };
      tdsBySection[sec].count++;
      tdsBySection[sec].taxable += r.taxableValue;
      tdsBySection[sec].tds += r.tdsDeducted;
    }

    const tcsBySection: Record<string, { section: string; count: number; taxable: number; tcs: number }> = {};
    for (const r of tcsList) {
      const sec = r.tcsSection || TCS_SECTION_DEFAULT;
      if (!tcsBySection[sec]) tcsBySection[sec] = { section: sec, count: 0, taxable: 0, tcs: 0 };
      tcsBySection[sec].count++;
      tcsBySection[sec].taxable += r.taxableValue;
      tcsBySection[sec].tcs += r.tcsCollected;
    }

    const tdsSections = Object.values(tdsBySection).map((s) => ({
      sectionCode: s.section,
      transactionCount: s.count,
      totalTaxableValue: r2(s.taxable),
      tdsAmount: r2(s.tds),
      averageRate: s.taxable > 0 ? r2((s.tds * 100) / s.taxable) : 0,
    }));

    const tcsSections = Object.values(tcsBySection).map((s) => ({
      sectionCode: s.section,
      transactionCount: s.count,
      totalTaxableValue: r2(s.taxable),
      tcsAmount: r2(s.tcs),
      averageRate: s.taxable > 0 ? r2((s.tcs * 100) / s.taxable) : 0,
    }));

    const summary = {
      totalTdsDeducted: r2(totalTdsDeducted),
      totalTdsTaxableValue: r2(totalTdsTaxable),
      tdsTransactionCount: tdsList.length,
      totalTcsCollected: r2(totalTcsCollected),
      totalTcsTaxableValue: r2(totalTcsTaxable),
      tcsTransactionCount: tcsList.length,
    };

    return {
      summary,
      tdsSections,
      tcsSections,
      tdsSummary: {
        totalDeducted: summary.totalTdsDeducted,
        totalTaxable: summary.totalTdsTaxableValue,
        count: tdsList.length,
        bySection: Object.values(tdsBySection),
      },
      tcsSummary: {
        totalCollected: summary.totalTcsCollected,
        totalTaxable: summary.totalTcsTaxableValue,
        count: tcsList.length,
        bySection: Object.values(tcsBySection),
      },
    };
  }

  async getTdsPartywise(companyId: number, startDate?: string, endDate?: string) {
    const tdsList = await this.getTdsRegister(companyId, startDate, endDate);
    const partyMap: Record<string, { partyName: string; pan: string; sections: Set<string>; billCount: number; totalTaxableValue: number; tdsDeducted: number; netPayments: number }> = {};

    for (const inv of tdsList) {
      const pid = inv.supplierName;
      if (!partyMap[pid]) {
        partyMap[pid] = {
          partyName: inv.supplierName,
          pan: inv.pan,
          sections: new Set(),
          billCount: 0,
          totalTaxableValue: 0,
          tdsDeducted: 0,
          netPayments: 0,
        };
      }
      partyMap[pid].billCount++;
      partyMap[pid].totalTaxableValue += inv.taxableValue;
      partyMap[pid].tdsDeducted += inv.tdsDeducted;
      partyMap[pid].netPayments += inv.netAmount;
      if (inv.tdsSection) partyMap[pid].sections.add(inv.tdsSection);
    }

    return Object.values(partyMap).map((p) => ({
      partyName: p.partyName,
      pan: p.pan,
      tdsSection: Array.from(p.sections).join(', ') || '—',
      billCount: p.billCount,
      totalTaxableValue: r2(p.totalTaxableValue),
      tdsDeducted: r2(p.tdsDeducted),
      netPayments: r2(p.netPayments),
    })).sort((a, b) => b.tdsDeducted - a.tdsDeducted);
  }

  async getTcsPartywise(companyId: number, startDate?: string, endDate?: string) {
    const tcsList = await this.getTcsRegister(companyId, startDate, endDate);
    const partyMap: Record<string, { partyName: string; pan: string; sections: Set<string>; billCount: number; totalTaxableValue: number; tcsCollected: number }> = {};

    for (const inv of tcsList) {
      const pid = inv.customerName;
      if (!partyMap[pid]) {
        partyMap[pid] = {
          partyName: inv.customerName,
          pan: inv.pan,
          sections: new Set(),
          billCount: 0,
          totalTaxableValue: 0,
          tcsCollected: 0,
        };
      }
      partyMap[pid].billCount++;
      partyMap[pid].totalTaxableValue += inv.taxableValue;
      partyMap[pid].tcsCollected += inv.tcsCollected;
      if (inv.tcsSection) partyMap[pid].sections.add(inv.tcsSection);
    }

    return Object.values(partyMap).map((p) => ({
      partyName: p.partyName,
      pan: p.pan,
      tcsSection: Array.from(p.sections).join(', ') || '—',
      billCount: p.billCount,
      totalTaxableValue: r2(p.totalTaxableValue),
      tcsCollected: r2(p.tcsCollected),
    })).sort((a, b) => b.tcsCollected - a.tcsCollected);
  }
}
