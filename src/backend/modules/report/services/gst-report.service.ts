// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — GST Report Sub-Service
//
// Every GST screen (Dashboard, GSTR-1, GSTR-3B, registers, analytics,
// GSTR-2B reconciliation) is built from the same normalised documents:
//  • amounts converted to INR with the document's own exchange rate (GST-01)
//  • returns / credit notes carry a negative sign (GST-02, GST-08)
//  • taxable value = net - tax - round-off (GST-04)
//  • exports and SEZ supplies are zero-rated, never B2C (GST-03)
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import {
  POSTED_INVOICE_STATUSES,
  r2,
  docRate,
  saleSign,
  purchaseSign,
  docLabel,
  headerTaxable,
  lineTaxable,
  dateKey,
  dmy,
  isForeignParty,
  validGstin,
} from './report-helpers';

/** B2C Large threshold for inter-state invoices to unregistered buyers (₹1 lakh from 1-Aug-2024). */
const B2CL_LIMIT = 100000;

interface NormLine {
  hsn: string;
  description: string;
  uqc: string;
  gstPct: number;
  carats: number;
  pieces: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  cess: number;
}

interface NormDoc {
  id: number;
  invoiceType: string;
  docLabel: string;
  voucherNumber: string;
  billNumber: string;
  date: Date;
  partyId: number;
  partyName: string;
  gstin: string;
  isRegistered: boolean;
  isForeign: boolean;
  isExport: boolean;
  isSez: boolean;
  pos: string;
  isInter: boolean;
  sign: 1 | -1;
  currency: string;
  exchangeRate: number;
  /** INR, unsigned (multiply by sign for book effect). */
  value: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  cess: number;
  lines: NormLine[];
  referenceBillNumber: string;
  referenceDate: Date | null;
}

@Injectable()
export class GstReportService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  // ─── Shared loading / normalisation ───────────────────────────

  private resolvePeriod(startDateStr?: string, endDateStr?: string) {
    const now = new Date();
    const fyStartYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const fyStart = new Date(Date.UTC(fyStartYear, 3, 1));
    const startDate = startDateStr ? new Date(startDateStr) : fyStart;
    const endDate = endDateStr ? new Date(endDateStr) : now;
    return { startDate, endDate };
  }

  private async companyContext(companyId: number) {
    const company: any = await this.prisma.company.findUnique({ where: { id: companyId } });
    const gstin = validGstin(company?.gstinNumber);
    const stateCode = String(company?.stateCode || '').trim() || (gstin ? gstin.substring(0, 2) : '');
    return { company, gstin, stateCode };
  }

  private async hsnDescriptions(): Promise<Map<string, string>> {
    const rows: any[] = await (this.prisma as any).hsnCode.findMany({ select: { hsnCode: true, description: true } });
    return new Map(rows.map((r) => [String(r.hsnCode), String(r.description || '')]));
  }

  private normalise(inv: any, side: 'SALE' | 'PURCHASE', companyState: string, hsnDesc: Map<string, string>): NormDoc {
    const party = side === 'SALE' ? inv.customer : inv.supplier;
    const rate = docRate(inv);
    const conv = (v: any) => r2((Number(v) || 0) * rate);
    const sign = side === 'SALE' ? saleSign(inv.invoiceType) : purchaseSign(inv.invoiceType);

    const gstin = validGstin((side === 'SALE' ? inv.customerGstin : inv.supplierGstin) || party?.gstinNumber);
    const regType = String(party?.gstRegType || '');
    const isForeign = isForeignParty(party);
    const isSez = regType === 'SEZ_DEVELOPER' || regType === 'SEZ_UNIT';
    const isExport = side === 'SALE' && (isForeign || inv.placeOfSupply === '96');

    const cgst = conv(inv.totalCgst);
    const sgst = conv(inv.totalSgst);
    const igst = conv(inv.totalIgst);
    const cess = conv(inv.totalCess);
    const taxable = r2(headerTaxable(inv) * rate);
    const value = conv(inv.netAmount);

    const partyState =
      String(inv.placeOfSupply || (side === 'SALE' ? inv.customerStateCode : inv.supplierStateCode) || party?.stateCode || '').trim() ||
      (gstin ? gstin.substring(0, 2) : '') ||
      companyState;
    let pos: string;
    if (isExport) pos = '96';
    else if (cgst + sgst !== 0) pos = companyState || partyState; // taxed as intra-state
    else pos = partyState;
    const isInter = isExport || isSez || igst !== 0 || (cgst + sgst === 0 && !!companyState && pos !== companyState);

    const lines: NormLine[] = (inv.items || []).map((it: any) => {
      const hsn = String(it.hsnNumber || it.quality?.hsnNumber || '').trim();
      const uqc = it.quality?.uqc === 'PCS' ? 'PCS' : 'CTS';
      return {
        hsn,
        description: hsnDesc.get(hsn) || it.quality?.qualityName || '',
        uqc,
        gstPct: Number(it.gstPct || 0),
        carats: Number(it.carats || 0),
        pieces: Number(it.pieces || 0),
        taxable: r2(lineTaxable(it) * rate),
        cgst: conv(it.cgstAmount),
        sgst: conv(it.sgstAmount),
        igst: conv(it.igstAmount),
        cess: conv(it.cessAmount),
      };
    });

    return {
      id: inv.id,
      invoiceType: inv.invoiceType,
      docLabel: docLabel(inv.invoiceType),
      voucherNumber: inv.voucherNumber,
      billNumber: inv.billNumber || inv.voucherNumber,
      date: inv.invoiceDate,
      partyId: party?.id,
      partyName: party?.accountName || '—',
      gstin,
      isRegistered: !!gstin,
      isForeign,
      isExport,
      isSez,
      pos,
      isInter,
      sign,
      currency: inv.transactionCurrency || 'INR',
      exchangeRate: rate,
      value,
      taxable,
      cgst,
      sgst,
      igst,
      cess,
      lines,
      referenceBillNumber: inv.referenceBillNumber || inv.referenceInvoice?.voucherNumber || '',
      referenceDate: inv.referenceInvoice?.invoiceDate || null,
    };
  }

  private async loadDocs(side: 'SALE' | 'PURCHASE', companyId: number, startDate: Date, endDate: Date) {
    const ctx = await this.companyContext(companyId);
    const hsnDesc = await this.hsnDescriptions();
    const where = {
      companyId,
      isDeleted: false,
      status: { in: POSTED_INVOICE_STATUSES as any[] },
      invoiceDate: { gte: startDate, lte: endDate },
    };
    const rows: any[] =
      side === 'SALE'
        ? await (this.prisma as any).saleInvoice.findMany({
            where,
            include: {
              customer: true,
              items: { include: { quality: true } },
              referenceInvoice: { select: { voucherNumber: true, invoiceDate: true } },
            },
            orderBy: [{ invoiceDate: 'asc' }, { id: 'asc' }],
          })
        : await (this.prisma as any).purchaseInvoice.findMany({
            where,
            include: {
              supplier: true,
              items: { include: { quality: true } },
              referenceInvoice: { select: { voucherNumber: true, invoiceDate: true } },
            },
            orderBy: [{ invoiceDate: 'asc' }, { id: 'asc' }],
          });
    const docs = rows.map((r) => this.normalise(r, side, ctx.stateCode, hsnDesc));
    if (side === 'SALE') {
      // Posted job-work income vouchers are outward supplies of service, SAC 9988 (JW-01).
      const jobs: any[] = await (this.prisma as any).jobVoucher.findMany({
        where: {
          companyId,
          isDeleted: false,
          jobType: 'JOB_INCOME',
          status: 'POSTED',
          voucherDate: { gte: startDate, lte: endDate },
        },
        include: { party: true, additionalCharges: true },
        orderBy: [{ voucherDate: 'asc' }, { id: 'asc' }],
      });
      for (const jv of jobs) docs.push(this.normaliseJob(jv, ctx.stateCode));
      docs.sort((a, b) => dateKey(a.date).localeCompare(dateKey(b.date)));
    } else {
      // GST charged by the subcontractor on job-work extra charges is input tax credit.
      const jobs: any[] = await (this.prisma as any).jobVoucher.findMany({
        where: {
          companyId,
          isDeleted: false,
          status: 'POSTED',
          voucherDate: { gte: startDate, lte: endDate },
          additionalCharges: { some: { chargeTarget: { in: ['VENDOR', 'BOTH'] } } },
        },
        include: { subcontractorParty: true, additionalCharges: true },
        orderBy: [{ voucherDate: 'asc' }, { id: 'asc' }],
      });
      for (const jv of jobs) {
        const doc = this.normaliseJobVendorExtras(jv, ctx.stateCode);
        if (doc) docs.push(doc);
      }
      docs.sort((a, b) => dateKey(a.date).localeCompare(dateKey(b.date)));
    }
    return { ctx, docs };
  }

  private normaliseJob(jv: any, companyState: string): NormDoc {
    const party = jv.party;
    const rate = docRate({ transactionCurrency: jv.transactionCurrency, exchangeRate: jv.exchangeRate });
    const conv = (v: any) => r2((Number(v) || 0) * rate);
    const gstin = validGstin(party?.gstinNumber);
    const cgst = conv(jv.cgstAmount);
    const sgst = conv(jv.sgstAmount);
    const igst = conv(jv.igstAmount);
    const mainRate = Number(jv.gstRate || 0);
    // Client-side extra charges are billed on the same job-work invoice.
    const clientExtras = (jv.additionalCharges || []).filter(
      (c: any) => c.chargeTarget === 'CLIENT' || c.chargeTarget === 'BOTH',
    );
    const extraByRate = new Map<number, number>();
    for (const c of clientExtras) {
      const cRate = c.applyGst !== false ? Number(c.gstPct ?? mainRate) : 0;
      extraByRate.set(cRate, (extraByRate.get(cRate) || 0) + (Number(c.amount) || 0));
    }
    const mainTaxable = conv(jv.totalAmount);
    const extrasTaxable = r2([...extraByRate.values()].reduce((t, v) => t + conv(v), 0));
    const taxable = r2(mainTaxable + extrasTaxable);
    const isForeign = isForeignParty(party);
    const isSez = party?.gstRegType === 'SEZ_DEVELOPER' || party?.gstRegType === 'SEZ_UNIT';
    const isExport = isForeign;
    const partyState = String(party?.stateCode || '').trim() || (gstin ? gstin.substring(0, 2) : '') || companyState;
    const pos = isExport ? '96' : cgst + sgst !== 0 ? companyState || partyState : partyState;
    const isInter = isExport || isSez || igst !== 0 || (cgst + sgst === 0 && !!companyState && pos !== companyState);
    return {
      id: jv.id,
      invoiceType: 'JOB_WORK',
      docLabel: 'Job Work Invoice',
      voucherNumber: jv.voucherNumber,
      billNumber: jv.billNumber || jv.voucherNumber,
      date: jv.voucherDate,
      partyId: party?.id,
      partyName: party?.accountName || '—',
      gstin,
      isRegistered: !!gstin,
      isForeign,
      isExport,
      isSez,
      pos,
      isInter,
      sign: 1,
      currency: jv.transactionCurrency || 'INR',
      exchangeRate: rate,
      value: r2(taxable + cgst + sgst + igst),
      taxable,
      cgst,
      sgst,
      igst,
      cess: 0,
      lines: this.jobLines(mainRate, mainTaxable, Number(jv.totalCarats || 0), extraByRate, conv, { cgst, sgst, igst }),
      referenceBillNumber: '',
      referenceDate: null,
    };
  }

  /**
   * SAC 9988 lines of a job-work document: the main job line plus one line per extra-charge
   * GST rate. The posted tax is split across the lines in proportion to each line's own tax.
   */
  private jobLines(
    mainRate: number,
    mainTaxable: number,
    carats: number,
    extraByRate: Map<number, number>,
    conv: (v: any) => number,
    posted: { cgst: number; sgst: number; igst: number },
  ) {
    const raw: Array<{ rate: number; taxable: number; carats: number; desc: string }> = [
      { rate: mainRate, taxable: mainTaxable, carats, desc: 'Job work services' },
    ];
    for (const [rate, amount] of extraByRate) {
      raw.push({ rate, taxable: conv(amount), carats: 0, desc: 'Job work extra charges' });
    }
    const weights = raw.map((l) => (l.taxable * l.rate) / 100);
    const totalWeight = weights.reduce((t, w) => t + w, 0);
    return raw
      .filter((l) => l.taxable !== 0)
      .map((l) => {
        const share = totalWeight > 0 ? (l.taxable * l.rate) / 100 / totalWeight : 0;
        return {
          hsn: '9988',
          description: l.desc,
          uqc: 'OTH',
          gstPct: l.rate,
          carats: l.carats,
          pieces: 0,
          taxable: l.taxable,
          cgst: r2(posted.cgst * share),
          sgst: r2(posted.sgst * share),
          igst: r2(posted.igst * share),
          cess: 0,
        };
      });
  }

  /** Inward-supply document for the GST a subcontractor charged on job-work extra charges. */
  private normaliseJobVendorExtras(jv: any, companyState: string): NormDoc | null {
    const party = jv.subcontractorParty;
    const rate = docRate({ transactionCurrency: jv.transactionCurrency, exchangeRate: jv.exchangeRate });
    const conv = (v: any) => r2((Number(v) || 0) * rate);
    const mainRate = Number(jv.gstRate || 0);
    const byRate = new Map<number, number>();
    for (const c of jv.additionalCharges || []) {
      if (c.chargeTarget !== 'VENDOR' && c.chargeTarget !== 'BOTH') continue;
      const cRate = c.applyGst !== false ? Number(c.gstPct ?? mainRate) : 0;
      byRate.set(cRate, (byRate.get(cRate) || 0) + (Number(c.amount) || 0));
    }
    const gstin = validGstin(party?.gstinNumber);
    const partyState = String(party?.stateCode || '').trim() || (gstin ? gstin.substring(0, 2) : '') || companyState;
    const isInter = !!companyState && partyState !== companyState;
    const lines = [...byRate.entries()]
      .map(([r, amount]) => {
        const taxable = conv(amount);
        const tax = r2((taxable * r) / 100);
        const half = r2(tax / 2);
        return {
          hsn: '9988',
          description: 'Job work extra charges (subcontractor)',
          uqc: 'OTH',
          gstPct: r,
          carats: 0,
          pieces: 0,
          taxable,
          cgst: isInter ? 0 : half,
          sgst: isInter ? 0 : r2(tax - half),
          igst: isInter ? tax : 0,
          cess: 0,
        };
      })
      .filter((l) => l.taxable !== 0);
    const sum = (k: 'taxable' | 'cgst' | 'sgst' | 'igst') => r2(lines.reduce((t, l) => t + l[k], 0));
    if (sum('cgst') + sum('sgst') + sum('igst') === 0) return null;
    const taxable = sum('taxable');
    return {
      id: jv.id,
      invoiceType: 'JOB_WORK',
      docLabel: 'Job Work Charges (Subcontractor)',
      voucherNumber: jv.voucherNumber,
      billNumber: jv.billNumber || jv.voucherNumber,
      date: jv.voucherDate,
      partyId: party?.id,
      partyName: party?.accountName || '—',
      gstin,
      isRegistered: !!gstin,
      isForeign: false,
      isExport: false,
      isSez: false,
      pos: partyState,
      isInter,
      sign: 1,
      currency: jv.transactionCurrency || 'INR',
      exchangeRate: rate,
      value: r2(taxable + sum('cgst') + sum('sgst') + sum('igst')),
      taxable,
      cgst: sum('cgst'),
      sgst: sum('sgst'),
      igst: sum('igst'),
      cess: 0,
      lines,
      referenceBillNumber: '',
      referenceDate: null,
    };
  }

  /** Lines of a document grouped by GST rate, plus any header remainder (extra charges). */
  private rateGroups(doc: NormDoc) {
    const groups = new Map<number, { rt: number; txval: number; iamt: number; camt: number; samt: number; csamt: number }>();
    for (const l of doc.lines) {
      const g = groups.get(l.gstPct) || { rt: l.gstPct, txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 };
      g.txval += l.taxable;
      g.iamt += l.igst;
      g.camt += l.cgst;
      g.samt += l.sgst;
      g.csamt += l.cess;
      groups.set(l.gstPct, g);
    }
    const sumTx = Array.from(groups.values()).reduce((s, g) => s + g.txval, 0);
    const rest = r2(doc.taxable - sumTx);
    if (Math.abs(rest) >= 1) {
      // Untaxed header amounts (extra charges) are reported at the rate they were taxed: nil.
      const g = groups.get(0) || { rt: 0, txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 };
      g.txval += rest;
      groups.set(0, g);
    }
    return Array.from(groups.values()).map((g) => ({
      rt: g.rt,
      txval: r2(g.txval),
      iamt: r2(g.iamt),
      camt: r2(g.camt),
      samt: r2(g.samt),
      csamt: r2(g.csamt),
    }));
  }

  // ─── GST Dashboard ────────────────────────────────────────────

  async getGstDashboard(companyId: number, startDateStr?: string, endDateStr?: string) {
    const { startDate, endDate } = this.resolvePeriod(startDateStr, endDateStr);
    const { docs: sales } = await this.loadDocs('SALE', companyId, startDate, endDate);
    const { docs: purchases } = await this.loadDocs('PURCHASE', companyId, startDate, endDate);
    const out = this.summariseOutput(sales);
    const itc = this.summariseItc(purchases);

    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlyMap = new Map<string, { sortKey: string; month: string; salesTaxable: number; outputTax: number; purchaseTaxable: number; inputTax: number; netTax: number }>();
    const monthRow = (d: Date) => {
      const k = dateKey(d).slice(0, 7);
      if (!monthlyMap.has(k)) {
        const [y, m] = k.split('-').map(Number);
        monthlyMap.set(k, { sortKey: k, month: `${months[m - 1]} ${y}`, salesTaxable: 0, outputTax: 0, purchaseTaxable: 0, inputTax: 0, netTax: 0 });
      }
      return monthlyMap.get(k)!;
    };
    for (const d of sales) {
      const row = monthRow(d.date);
      const tax = d.sign * (d.cgst + d.sgst + d.igst + d.cess);
      row.salesTaxable += d.sign * d.taxable;
      row.outputTax += tax;
      row.netTax += tax;
    }
    for (const d of purchases) {
      if (!d.isRegistered && !d.isForeign) continue; // no ITC on unregistered suppliers
      const row = monthRow(d.date);
      const tax = d.sign * (d.cgst + d.sgst + d.igst + d.cess);
      row.purchaseTaxable += d.sign * d.taxable;
      row.inputTax += tax;
      row.netTax -= tax;
    }
    const monthlyTrends = Array.from(monthlyMap.values())
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey))
      .map(({ sortKey, ...m }) => ({
        ...m,
        salesTaxable: r2(m.salesTaxable),
        outputTax: r2(m.outputTax),
        purchaseTaxable: r2(m.purchaseTaxable),
        inputTax: r2(m.inputTax),
        netTax: r2(m.netTax),
      }));

    // Rate-wise output tax from the actual line taxes (not a pro-rata split).
    const rateMap = new Map<number, { gstRate: number; taxableValue: number; cgst: number; sgst: number; igst: number }>();
    for (const d of sales) {
      for (const g of this.rateGroups(d)) {
        const r = rateMap.get(g.rt) || { gstRate: g.rt, taxableValue: 0, cgst: 0, sgst: 0, igst: 0 };
        r.taxableValue += d.sign * g.txval;
        r.cgst += d.sign * g.camt;
        r.sgst += d.sign * g.samt;
        r.igst += d.sign * g.iamt;
        rateMap.set(g.rt, r);
      }
    }
    const rateBreakdown = Array.from(rateMap.values())
      .sort((a, b) => a.gstRate - b.gstRate)
      .map((r) => ({
        gstRate: r.gstRate,
        taxableValue: r2(r.taxableValue),
        cgst: r2(r.cgst),
        sgst: r2(r.sgst),
        igst: r2(r.igst),
        totalTax: r2(r.cgst + r.sgst + r.igst),
      }));

    const outCgst = out.domestic.cgst + out.zeroRated.cgst;
    const outSgst = out.domestic.sgst + out.zeroRated.sgst;
    const outIgst = out.domestic.igst + out.zeroRated.igst;
    const totalOutputTax = outCgst + outSgst + outIgst;
    const totalInputTax = itc.net.cgst + itc.net.sgst + itc.net.igst;
    const netTotal = totalOutputTax - totalInputTax;

    return {
      period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
      summary: {
        sales: {
          invoiceCount: sales.filter((d) => d.sign > 0).length,
          returnCount: sales.filter((d) => d.sign < 0).length,
          grossAmount: r2(sales.reduce((s, d) => s + d.sign * d.value, 0)),
          taxableValue: r2(out.domestic.taxable + out.zeroRated.taxable + out.nil.taxable),
          cgst: r2(outCgst),
          sgst: r2(outSgst),
          igst: r2(outIgst),
          totalOutputTax: r2(totalOutputTax),
        },
        purchases: {
          invoiceCount: purchases.filter((d) => d.invoiceType === 'PURCHASE_INVOICE').length,
          returnCount: purchases.filter((d) => d.invoiceType !== 'PURCHASE_INVOICE').length,
          grossAmount: r2(purchases.reduce((s, d) => s + d.sign * d.value, 0)),
          taxableValue: r2(purchases.reduce((s, d) => s + d.sign * d.taxable, 0)),
          cgst: r2(itc.net.cgst),
          sgst: r2(itc.net.sgst),
          igst: r2(itc.net.igst),
          totalInputTax: r2(totalInputTax),
        },
        netLiability: {
          cgst: r2(outCgst - itc.net.cgst),
          sgst: r2(outSgst - itc.net.sgst),
          igst: r2(outIgst - itc.net.igst),
          total: r2(netTotal),
          isPayable: netTotal > 0,
        },
      },
      monthlyTrends,
      rateBreakdown,
    };
  }

  /** Output tax split the way GSTR-3B table 3.1 needs it. Signed, INR. */
  private summariseOutput(sales: NormDoc[]) {
    const blank = () => ({ taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 });
    const domestic = blank();
    const zeroRated = blank();
    const nil = blank();
    for (const d of sales) {
      const tax = d.cgst + d.sgst + d.igst + d.cess;
      const bucket = d.isExport || d.isSez ? zeroRated : tax === 0 ? nil : domestic;
      bucket.taxable += d.sign * d.taxable;
      bucket.igst += d.sign * d.igst;
      bucket.cgst += d.sign * d.cgst;
      bucket.sgst += d.sign * d.sgst;
      bucket.cess += d.sign * d.cess;
    }
    return { domestic, zeroRated, nil };
  }

  /** ITC split for GSTR-3B table 4. Signed, INR. */
  private summariseItc(purchases: NormDoc[]) {
    const blank = () => ({ igst: 0, cgst: 0, sgst: 0, cess: 0 });
    const imports = blank();
    const others = blank();
    const ineligible = blank();
    for (const d of purchases) {
      // Tax charged by a supplier with no GSTIN can never be claimed (G2B-04).
      const bucket = d.isForeign ? imports : d.isRegistered ? others : ineligible;
      bucket.igst += d.sign * d.igst;
      bucket.cgst += d.sign * d.cgst;
      bucket.sgst += d.sign * d.sgst;
      bucket.cess += d.sign * d.cess;
    }
    const net = {
      igst: imports.igst + others.igst,
      cgst: imports.cgst + others.cgst,
      sgst: imports.sgst + others.sgst,
      cess: imports.cess + others.cess,
    };
    return { imports, others, ineligible, net };
  }

  // ─── GSTR-1 ───────────────────────────────────────────────────

  async getGstr1Report(companyId: number, startDateStr?: string, endDateStr?: string) {
    const { startDate, endDate } = this.resolvePeriod(startDateStr, endDateStr);
    const { ctx, docs } = await this.loadDocs('SALE', companyId, startDate, endDate);

    const b2b: any[] = [];
    const b2cl: any[] = [];
    const b2cs: any[] = [];
    const exp: any[] = [];
    const cdnr: any[] = [];
    const cdnur: any[] = [];
    const hsnMap = new Map<string, any>();

    const base = (d: NormDoc) => ({
      id: d.id,
      formattedDate: dmy(d.date),
      placeOfSupply: d.pos,
      taxableValue: d.taxable,
      cgst: d.cgst,
      sgst: d.sgst,
      igst: d.igst,
      cess: d.cess,
      totalTax: r2(d.cgst + d.sgst + d.igst + d.cess),
      currency: d.currency,
      exchangeRate: d.exchangeRate,
      rateGroups: this.rateGroups(d),
    });

    for (const d of docs) {
      const isNote = d.invoiceType !== 'SALE_INVOICE' && d.invoiceType !== 'JOB_WORK';
      const noteType = d.invoiceType === 'SALE_RETURN' ? 'C' : 'D';
      const zeroTax = d.igst === 0 && d.cgst === 0 && d.sgst === 0;

      if (isNote) {
        const note = {
          ...base(d),
          gstin: d.gstin || 'URP',
          partyName: d.partyName,
          noteType,
          noteTypeName: noteType === 'C' ? 'Credit Note (Return)' : 'Debit Note',
          noteNumber: d.voucherNumber,
          noteDate: d.date,
          originalInvoiceNumber: d.referenceBillNumber || '—',
          originalInvoiceDate: d.referenceDate,
          noteValue: d.value,
        };
        if (d.isRegistered && !d.isExport) {
          cdnr.push({ ...note, table: 'CDNR', invoiceType: d.isSez ? (zeroTax ? 'SEZ without payment' : 'SEZ with payment') : 'Regular' });
        } else if (d.isExport) {
          cdnur.push({ ...note, table: 'CDNUR', urType: zeroTax ? 'EXPWOP' : 'EXPWP' });
        } else if (d.isInter && d.value > B2CL_LIMIT) {
          cdnur.push({ ...note, table: 'CDNUR', urType: 'B2CL' });
        } else {
          // Small B2C notes are netted into B2CS (a credit note reduces it).
          b2cs.push({
            ...base(d),
            type: d.isInter ? 'Interstate' : 'Intrastate',
            invoiceNumber: d.voucherNumber,
            invoiceDate: d.date,
            invoiceValue: r2(d.sign * d.value),
            taxableValue: r2(d.sign * d.taxable),
            cgst: r2(d.sign * d.cgst),
            sgst: r2(d.sign * d.sgst),
            igst: r2(d.sign * d.igst),
            cess: r2(d.sign * d.cess),
            totalTax: r2(d.sign * (d.cgst + d.sgst + d.igst + d.cess)),
            noteType,
            rateGroups: this.rateGroups(d).map((g) => ({
              ...g,
              txval: r2(d.sign * g.txval),
              iamt: r2(d.sign * g.iamt),
              camt: r2(d.sign * g.camt),
              samt: r2(d.sign * g.samt),
              csamt: r2(d.sign * g.csamt),
            })),
          });
        }
      } else if (d.isExport) {
        exp.push({
          ...base(d),
          partyName: d.partyName,
          invoiceNumber: d.voucherNumber,
          invoiceDate: d.date,
          invoiceValue: d.value,
          exportType: zeroTax ? 'WOPAY' : 'WPAY',
        });
      } else if (d.isRegistered) {
        b2b.push({
          ...base(d),
          gstin: d.gstin,
          partyName: d.partyName,
          invoiceNumber: d.voucherNumber,
          invoiceDate: d.date,
          invoiceValue: d.value,
          reverseCharge: 'N',
          invoiceType: d.isSez ? (zeroTax ? 'SEZ without payment' : 'SEZ with payment') : 'Regular',
          invTypCode: d.isSez ? (zeroTax ? 'SEWOP' : 'SEWP') : 'R',
        });
      } else if (d.isInter && d.value > B2CL_LIMIT) {
        b2cl.push({
          ...base(d),
          partyName: d.partyName,
          invoiceNumber: d.voucherNumber,
          invoiceDate: d.date,
          invoiceValue: d.value,
        });
      } else {
        b2cs.push({
          ...base(d),
          type: d.isInter ? 'Interstate' : 'Intrastate',
          invoiceNumber: d.voucherNumber,
          invoiceDate: d.date,
          invoiceValue: d.value,
        });
      }

      // HSN summary: one row per 8-digit HSN and rate; notes signed (GST-05).
      for (const l of d.lines) {
        const key = `${l.hsn}|${l.gstPct}`;
        if (!hsnMap.has(key)) {
          hsnMap.set(key, {
            id: `hsn-${key}`,
            hsnCode: l.hsn || '—',
            description: l.description,
            uqc: l.uqc,
            gstRate: l.gstPct,
            totalQty: 0,
            totalCarats: 0,
            totalValue: 0,
            taxableValue: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            cess: 0,
          });
        }
        const h = hsnMap.get(key);
        h.totalQty += d.sign * (l.uqc === 'PCS' ? l.pieces : l.carats);
        h.totalCarats += d.sign * l.carats;
        h.taxableValue += d.sign * l.taxable;
        h.cgst += d.sign * l.cgst;
        h.sgst += d.sign * l.sgst;
        h.igst += d.sign * l.igst;
        h.cess += d.sign * l.cess;
        h.totalValue += d.sign * (l.taxable + l.cgst + l.sgst + l.igst + l.cess);
      }
    }

    const hsnSummary = Array.from(hsnMap.values())
      .sort((a, b) => String(a.hsnCode).localeCompare(String(b.hsnCode)) || a.gstRate - b.gstRate)
      .map((h) => ({
        ...h,
        totalQty: Math.round(h.totalQty * 1000) / 1000,
        totalCarats: Math.round(h.totalCarats * 1000) / 1000,
        totalValue: r2(h.totalValue),
        taxableValue: r2(h.taxableValue),
        cgst: r2(h.cgst),
        sgst: r2(h.sgst),
        igst: r2(h.igst),
        cess: r2(h.cess),
        totalTax: r2(h.cgst + h.sgst + h.igst + h.cess),
      }));

    const docSummary = await this.docIssuedSummary(companyId, startDate, endDate);

    const startKey = startDateStr ? String(startDateStr).slice(0, 7) : dateKey(startDate).slice(0, 7);
    const endKey = endDateStr ? String(endDateStr).slice(0, 7) : dateKey(endDate).slice(0, 7);
    const [fpYear, fpMonth] = startKey.split('-');

    return {
      gstin: ctx.gstin,
      companyName: ctx.company?.companyName || '',
      // Return period MMYYYY of the selected month (PRN-22).
      fp: `${fpMonth}${fpYear}`,
      periodSpansMultipleMonths: startKey !== endKey,
      grossTurnover: r2(docs.reduce((s, d) => s + d.sign * d.value, 0)),
      b2b,
      b2cl,
      b2cs,
      exp,
      cdnr,
      cdnur,
      hsnSummary,
      docSummary,
    };
  }

  /** Documents issued (table 13): one row per document nature and number series. */
  private async docIssuedSummary(companyId: number, startDate: Date, endDate: Date) {
    const all: any[] = await (this.prisma as any).saleInvoice.findMany({
      where: { companyId, invoiceDate: { gte: startDate, lte: endDate } },
      select: { voucherNumber: true, invoiceType: true, status: true, isDeleted: true },
    });
    const natures: Record<string, { docNum: number; docType: string }> = {
      SALE_INVOICE: { docNum: 1, docType: 'Invoices for outward supply' },
      SALE_DEBIT_NOTE: { docNum: 4, docType: 'Debit Note' },
      SALE_RETURN: { docNum: 5, docType: 'Credit Note' },
    };
    const groups = new Map<string, { docNum: number; docType: string; series: string; nums: { n: number; v: string }[]; total: number; cancelled: number }>();
    for (const row of all) {
      if (row.status === 'DRAFT') continue;
      const nature = natures[row.invoiceType];
      if (!nature || !row.voucherNumber) continue;
      const m = String(row.voucherNumber).match(/^(.*?)(\d+)$/);
      const series = m ? m[1] : String(row.voucherNumber);
      const key = `${nature.docNum}|${series}`;
      if (!groups.has(key)) groups.set(key, { ...nature, series, nums: [], total: 0, cancelled: 0 });
      const g = groups.get(key)!;
      g.nums.push({ n: m ? Number(m[2]) : 0, v: row.voucherNumber });
      g.total += 1;
      if (row.isDeleted || row.status === 'CANCELLED' || row.status === 'DELETED') g.cancelled += 1;
    }
    return Array.from(groups.values())
      .sort((a, b) => a.docNum - b.docNum || a.series.localeCompare(b.series))
      .map((g, idx) => {
        const sorted = g.nums.sort((a, b) => a.n - b.n || a.v.localeCompare(b.v));
        return {
          id: `doc-${idx}`,
          docNum: g.docNum,
          docType: g.docType,
          series: g.series,
          from: sorted[0]?.v || '—',
          to: sorted[sorted.length - 1]?.v || '—',
          totalCount: g.total,
          cancelledCount: g.cancelled,
          netIssued: g.total - g.cancelled,
        };
      });
  }

  async generateGstr1Json(companyId: number, startDateStr?: string, endDateStr?: string) {
    const report = await this.getGstr1Report(companyId, startDateStr, endDateStr);
    if (!report.gstin) {
      throw new BadRequestException('The company has no valid GSTIN. Set it in Company settings before exporting GSTR-1.');
    }
    if (report.periodSpansMultipleMonths) {
      throw new BadRequestException('GSTR-1 JSON is filed per month. Select a single return month (first to last day of one month).');
    }

    const itms = (groups: any[], withCgst: boolean) =>
      groups.map((g, idx) => ({
        num: idx + 1,
        itm_det: withCgst
          ? { txval: g.txval, rt: g.rt, iamt: g.iamt, camt: g.camt, samt: g.samt, csamt: g.csamt }
          : { txval: g.txval, rt: g.rt, iamt: g.iamt, csamt: g.csamt },
      }));

    // B2B grouped by customer GSTIN.
    const b2bMap = new Map<string, any[]>();
    for (const row of report.b2b) {
      if (!b2bMap.has(row.gstin)) b2bMap.set(row.gstin, []);
      b2bMap.get(row.gstin)!.push({
        inum: row.invoiceNumber,
        idt: dmy(row.invoiceDate),
        val: row.invoiceValue,
        pos: row.placeOfSupply,
        rchrg: 'N',
        inv_typ: row.invTypCode,
        itms: itms(row.rateGroups, true),
      });
    }

    const b2clMap = new Map<string, any[]>();
    for (const row of report.b2cl) {
      if (!b2clMap.has(row.placeOfSupply)) b2clMap.set(row.placeOfSupply, []);
      b2clMap.get(row.placeOfSupply)!.push({
        inum: row.invoiceNumber,
        idt: dmy(row.invoiceDate),
        val: row.invoiceValue,
        itms: itms(row.rateGroups, false),
      });
    }

    // B2CS is reported in aggregate per supply type, POS and rate.
    const b2csMap = new Map<string, any>();
    for (const row of report.b2cs) {
      const splyTy = row.type === 'Interstate' ? 'INTER' : 'INTRA';
      for (const g of row.rateGroups) {
        const key = `${splyTy}|${row.placeOfSupply}|${g.rt}`;
        const agg = b2csMap.get(key) || { sply_ty: splyTy, pos: row.placeOfSupply, typ: 'OE', rt: g.rt, txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 };
        agg.txval += g.txval;
        agg.iamt += g.iamt;
        agg.camt += g.camt;
        agg.samt += g.samt;
        agg.csamt += g.csamt;
        b2csMap.set(key, agg);
      }
    }
    const b2cs = Array.from(b2csMap.values()).map((a) => {
      const base: any = { sply_ty: a.sply_ty, pos: a.pos, typ: a.typ, rt: a.rt, txval: r2(a.txval), csamt: r2(a.csamt) };
      if (a.sply_ty === 'INTER') base.iamt = r2(a.iamt);
      else { base.camt = r2(a.camt); base.samt = r2(a.samt); }
      return base;
    });

    const expMap = new Map<string, any[]>();
    for (const row of report.exp) {
      if (!expMap.has(row.exportType)) expMap.set(row.exportType, []);
      expMap.get(row.exportType)!.push({
        inum: row.invoiceNumber,
        idt: dmy(row.invoiceDate),
        val: row.invoiceValue,
        itms: row.rateGroups.map((g: any) => ({ txval: g.txval, rt: g.rt, iamt: g.iamt, csamt: g.csamt })),
      });
    }

    const cdnrMap = new Map<string, any[]>();
    for (const row of report.cdnr) {
      if (!cdnrMap.has(row.gstin)) cdnrMap.set(row.gstin, []);
      cdnrMap.get(row.gstin)!.push({
        ntty: row.noteType,
        nt_num: row.noteNumber,
        nt_dt: dmy(row.noteDate),
        val: row.noteValue,
        pos: row.placeOfSupply,
        rchrg: 'N',
        inv_typ: row.invoiceType === 'Regular' ? 'R' : row.invoiceType === 'SEZ with payment' ? 'SEWP' : 'SEWOP',
        itms: itms(row.rateGroups, true),
      });
    }

    const cdnur = report.cdnur.map((row: any) => {
      const n: any = {
        typ: row.urType,
        ntty: row.noteType,
        nt_num: row.noteNumber,
        nt_dt: dmy(row.noteDate),
        val: row.noteValue,
        itms: itms(row.rateGroups, false),
      };
      if (row.urType === 'B2CL') n.pos = row.placeOfSupply;
      return n;
    });

    const jsonPayload: any = {
      gstin: report.gstin,
      fp: report.fp,
      b2b: Array.from(b2bMap.entries()).map(([ctin, inv]) => ({ ctin, inv })),
      b2cl: Array.from(b2clMap.entries()).map(([pos, inv]) => ({ pos, inv })),
      b2cs,
      exp: Array.from(expMap.entries()).map(([exp_typ, inv]) => ({ exp_typ, inv })),
      cdnr: Array.from(cdnrMap.entries()).map(([ctin, nt]) => ({ ctin, nt })),
      cdnur,
      hsn: {
        data: report.hsnSummary
          .filter((h: any) => h.hsnCode && h.hsnCode !== '—')
          .map((h: any, idx: number) => ({
            num: idx + 1,
            hsn_sc: h.hsnCode,
            desc: h.description,
            uqc: h.uqc,
            qty: h.totalQty,
            rt: h.gstRate,
            txval: h.taxableValue,
            iamt: h.igst,
            camt: h.cgst,
            samt: h.sgst,
            csamt: h.cess,
          })),
      },
      doc_issue: {
        doc_det: Array.from(
          report.docSummary.reduce((m: Map<number, any[]>, d: any) => {
            if (!m.has(d.docNum)) m.set(d.docNum, []);
            m.get(d.docNum)!.push({
              num: m.get(d.docNum)!.length + 1,
              from: d.from,
              to: d.to,
              totnum: d.totalCount,
              cancel: d.cancelledCount,
              net_issue: d.netIssued,
            });
            return m;
          }, new Map<number, any[]>()).entries(),
        ).map(([doc_num, docs]) => ({ doc_num, docs })),
      },
    };
    // Drop empty sections; the offline tool rejects empty arrays in some tables.
    for (const k of ['b2b', 'b2cl', 'b2cs', 'exp', 'cdnr', 'cdnur']) {
      if (Array.isArray(jsonPayload[k]) && jsonPayload[k].length === 0) delete jsonPayload[k];
    }
    if (jsonPayload.hsn.data.length === 0) delete jsonPayload.hsn;
    if (jsonPayload.doc_issue.doc_det.length === 0) delete jsonPayload.doc_issue;

    return {
      filename: `GSTR1_${report.gstin}_${report.fp}.json`,
      payload: jsonPayload,
    };
  }

  // ─── GST registers (GSTR-2 / output register) ─────────────────

  private registerRow(d: NormDoc) {
    return {
      id: d.id,
      date: dmy(d.date),
      invoiceDate: dateKey(d.date),
      voucherNumber: d.billNumber,
      invoiceNo: d.billNumber,
      billNo: d.billNumber,
      ownVoucherNumber: d.voucherNumber,
      invoiceType: d.invoiceType,
      docLabel: d.docLabel,
      sign: d.sign,
      partyId: d.partyId,
      partyName: d.partyName,
      gstin: d.gstin || 'URP',
      partyGstin: d.gstin || 'URP',
      isRegistered: d.isRegistered,
      isForeign: d.isForeign,
      stateCode: d.pos,
      currency: d.currency,
      exchangeRate: d.exchangeRate,
      // Signed INR: returns and credit notes are negative (GST-02 / GST-08).
      grossAmount: r2(d.sign * d.value),
      taxableValue: r2(d.sign * d.taxable),
      cgst: r2(d.sign * d.cgst),
      sgst: r2(d.sign * d.sgst),
      igst: r2(d.sign * d.igst),
      netAmount: r2(d.sign * d.value),
    };
  }

  async getGstRegisters(companyId: number, startDateStr?: string, endDateStr?: string) {
    const { startDate, endDate } = this.resolvePeriod(startDateStr, endDateStr);
    const { docs: sales } = await this.loadDocs('SALE', companyId, startDate, endDate);
    const { docs: purchases } = await this.loadDocs('PURCHASE', companyId, startDate, endDate);
    const salesRegister = sales.map((d) => ({ ...this.registerRow(d), voucherNumber: d.voucherNumber, invoiceNo: d.voucherNumber, billNo: d.voucherNumber }));
    const purchaseRegister = purchases.map((d) => this.registerRow(d));
    return {
      period: { startDate, endDate },
      inputRegister: purchaseRegister,
      outputRegister: salesRegister,
      salesRegister,
      purchaseRegister,
    };
  }

  // ─── GSTR-2B reconciliation ───────────────────────────────────

  async reconcileItc(companyId: number, gstr2bList: any[], startDateStr?: string, endDateStr?: string) {
    const registers = await this.getGstRegisters(companyId, startDateStr, endDateStr);
    // A purchase from a supplier with no GSTIN can never appear in GSTR-2B (G2B-04).
    const allBooks = registers.purchaseRegister;
    const purchaseReg = allBooks.filter((p: any) => p.isRegistered && !p.isForeign);
    const excludedUnregistered = allBooks.length - purchaseReg.length;

    const accounts: any[] = await this.prisma.account.findMany({
      where: { companyId, isDeleted: false, gstinNumber: { not: null } },
      select: { id: true, accountName: true, gstinNumber: true },
    });
    const accountByGstin = new Map<string, any>();
    for (const a of accounts) {
      const g = validGstin(a.gstinNumber);
      if (g && !accountByGstin.has(g)) accountByGstin.set(g, a);
    }

    const normNo = (v: any) => String(v || '').replace(/\s+/g, '').toUpperCase();
    const reconciledList: any[] = [];
    const matchedBookIds = new Set<string | number>();

    let matchedItc = 0;
    let mismatchItc = 0;
    let notInBooksItc = 0;
    let supplierPendingItc = 0;
    let matchedCount = 0;
    let mismatchCount = 0;
    let notInBooksCount = 0;

    const list = Array.isArray(gstr2bList) ? gstr2bList : [];
    for (let idx = 0; idx < list.length; idx++) {
      const item2b = list[idx] || {};
      const gstin = validGstin(item2b.partyGstin || item2b.gstin || item2b.ctin);
      const invNum = normNo(item2b.billNo || item2b.invoiceNumber || item2b.inum);
      // Values keep their sign: a supplier credit note is negative (G2B-03).
      const taxVal = r2(Number(item2b.portalTaxable ?? item2b.taxableValue ?? item2b.txval ?? 0));
      const taxAmt = r2(
        item2b.portalTax != null
          ? Number(item2b.portalTax)
          : Number(item2b.igst ?? item2b.iamt ?? 0) + Number(item2b.cgst ?? item2b.camt ?? 0) + Number(item2b.sgst ?? item2b.samt ?? 0),
      );
      const isNote2b = taxVal < 0 || taxAmt < 0 || item2b.docType === 'CN';

      // The supplier GSTIN must always match; a bill number alone is not unique
      // across suppliers (G2B-02).
      const candidates = purchaseReg.filter(
        (p: any) => !matchedBookIds.has(p.id) && p.partyGstin === gstin && normNo(p.billNo) === invNum,
      );
      const bookMatch =
        candidates.find((p: any) => (p.sign < 0) === isNote2b) || candidates[0];

      const knownAccount = gstin ? accountByGstin.get(gstin) : null;
      if (gstin && invNum && bookMatch) {
        matchedBookIds.add(bookMatch.id);
        const localTax = r2(bookMatch.cgst + bookMatch.sgst + bookMatch.igst);
        const clean = Math.abs(localTax - taxAmt) < 2.0 && Math.abs(bookMatch.taxableValue - taxVal) < 5.0;
        if (clean) { matchedItc += localTax; matchedCount++; } else { mismatchItc += localTax; mismatchCount++; }
        reconciledList.push({
          id: `rec-${clean ? 'm' : 'mm'}-${idx}`,
          partyGstin: gstin,
          billNo: bookMatch.billNo,
          billDate: item2b.invoiceDate || bookMatch.invoiceDate,
          partyName: bookMatch.partyName,
          docLabel: bookMatch.docLabel,
          localTaxable: bookMatch.taxableValue,
          localTax,
          portalTaxable: taxVal,
          portalTax: taxAmt,
          status: clean ? 'MATCHED' : 'MISMATCH',
          purchaseId: bookMatch.id,
        });
      } else {
        notInBooksItc += taxAmt;
        notInBooksCount++;
        reconciledList.push({
          id: `rec-nib-${idx}`,
          partyGstin: gstin || String(item2b.partyGstin || item2b.ctin || '—'),
          billNo: item2b.billNo || item2b.invoiceNumber || item2b.inum || '—',
          billDate: item2b.invoiceDate || null,
          partyName: knownAccount?.accountName || item2b.partyName || item2b.trdnm || 'Supplier not in masters',
          partyId: knownAccount?.id || null,
          docLabel: isNote2b ? 'Credit Note' : 'Invoice',
          localTaxable: null,
          localTax: null,
          portalTaxable: taxVal,
          portalTax: taxAmt,
          portalCgst: Number(item2b.cgst ?? item2b.camt ?? 0),
          portalSgst: Number(item2b.sgst ?? item2b.samt ?? 0),
          portalIgst: Number(item2b.igst ?? item2b.iamt ?? 0),
          isNote: isNote2b,
          status: 'NOT_IN_BOOKS',
        });
      }
    }

    for (const p of purchaseReg) {
      if (matchedBookIds.has(p.id)) continue;
      const localTax = r2(p.cgst + p.sgst + p.igst);
      supplierPendingItc += localTax;
      reconciledList.push({
        id: `rec-mip-${p.id}`,
        partyGstin: p.partyGstin,
        billNo: p.billNo,
        billDate: p.invoiceDate,
        partyName: p.partyName,
        docLabel: p.docLabel,
        localTaxable: p.taxableValue,
        localTax,
        portalTaxable: null,
        portalTax: null,
        status: 'MISSING_IN_PORTAL',
        purchaseId: p.id,
      });
    }

    const totalLocalItc = purchaseReg.reduce((sum: number, p: any) => sum + p.cgst + p.sgst + p.igst, 0);

    return {
      summary: {
        matchedItc: r2(matchedItc),
        mismatchItc: r2(mismatchItc),
        supplierPendingItc: r2(supplierPendingItc),
        notInBooksItc: r2(notInBooksItc),
        totalLocalItc: r2(totalLocalItc),
        totalBooksInvoices: purchaseReg.length,
        totalGstr2bInvoices: list.length,
        matchedCount,
        mismatchCount,
        notInBooksCount,
        missingInPortalCount: purchaseReg.length - matchedBookIds.size,
        excludedUnregistered,
      },
      reconciledList,
    };
  }

  /** Stored GSTR-2B uploads live per company and return period (G2B-05). */
  private gstr2bKey(period: string) {
    return `gstr2b:${period}`;
  }

  async getGstr2bUpload(companyId: number, period: string) {
    if (!/^\d{6}$/.test(String(period || ''))) throw new BadRequestException('Return period must be MMYYYY');
    const rec: any = await (this.prisma as any).systemSetting.findFirst({
      where: { companyId, settingKey: this.gstr2bKey(period) },
    });
    return rec?.settingValue || null;
  }

  async saveGstr2bUpload(
    companyId: number,
    data: { period: string; fileName?: string; recipientGstin?: string; rows: any[] },
    userId?: number,
  ) {
    const period = String(data?.period || '');
    if (!/^\d{6}$/.test(period)) throw new BadRequestException('Return period must be MMYYYY');
    if (!Array.isArray(data?.rows)) throw new BadRequestException('No GSTR-2B rows to save');
    const { gstin } = await this.companyContext(companyId);
    const fileGstin = validGstin(data.recipientGstin);
    if (fileGstin && gstin && fileGstin !== gstin) {
      throw new BadRequestException(`This GSTR-2B belongs to GSTIN ${fileGstin}, not to this company (${gstin}).`);
    }
    const value = {
      period,
      fileName: data.fileName || '',
      recipientGstin: fileGstin,
      uploadedAt: new Date().toISOString(),
      rows: data.rows,
    };
    await (this.prisma as any).systemSetting.upsert({
      where: { companyId_settingKey: { companyId, settingKey: this.gstr2bKey(period) } },
      create: { companyId, settingKey: this.gstr2bKey(period), settingValue: value, category: 'GSTR2B', description: `GSTR-2B ${period}`, updatedBy: userId ?? null },
      update: { settingValue: value, updatedBy: userId ?? null },
    });
    return value;
  }

  async deleteGstr2bUpload(companyId: number, period: string) {
    if (!/^\d{6}$/.test(String(period || ''))) throw new BadRequestException('Return period must be MMYYYY');
    await (this.prisma as any).systemSetting.deleteMany({ where: { companyId, settingKey: this.gstr2bKey(period) } });
    return { deleted: true };
  }

  // ─── GSTR-3B ──────────────────────────────────────────────────

  async getGstr3bSummary(companyId: number, startDateStr?: string, endDateStr?: string) {
    const { startDate, endDate } = this.resolvePeriod(startDateStr, endDateStr);
    const { ctx, docs: sales } = await this.loadDocs('SALE', companyId, startDate, endDate);
    const { docs: purchases } = await this.loadDocs('PURCHASE', companyId, startDate, endDate);
    const out = this.summariseOutput(sales);
    const itc = this.summariseItc(purchases);

    const row31 = (label: string, b: { taxable: number; igst: number; cgst: number; sgst: number; cess: number }) => ({
      label,
      taxable: r2(b.taxable),
      igst: r2(b.igst),
      cgst: r2(b.cgst),
      sgst: r2(b.sgst),
      cess: r2(b.cess),
    });
    const row4 = (label: string, b: { igst: number; cgst: number; sgst: number; cess: number }) => ({
      label,
      igst: r2(b.igst),
      cgst: r2(b.cgst),
      sgst: r2(b.sgst),
      cess: r2(b.cess),
    });
    const zero = { taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 };
    const outIgst = out.domestic.igst + out.zeroRated.igst;
    const outCgst = out.domestic.cgst + out.zeroRated.cgst;
    const outSgst = out.domestic.sgst + out.zeroRated.sgst;

    return {
      company: { companyName: ctx.company?.companyName || '', gstin: ctx.gstin },
      period: { startDate: dateKey(startDate), endDate: dateKey(endDate) },
      table31: {
        a: row31('(a) Outward taxable supplies (other than zero rated, nil rated and exempted)', out.domestic),
        b: row31('(b) Outward taxable supplies (zero rated: exports and SEZ)', out.zeroRated),
        c: row31('(c) Other outward supplies (Nil rated, exempted)', out.nil),
        d: row31('(d) Inward supplies (liable to reverse charge)', zero),
        e: row31('(e) Non-GST outward supplies', zero),
      },
      table4: {
        a1: row4('(1) Import of goods', itc.imports),
        a3: row4('(3) Inward supplies liable to reverse charge', { igst: 0, cgst: 0, sgst: 0, cess: 0 }),
        a5: row4('(5) All other ITC (Purchases, net of returns and credit notes)', itc.others),
        b: row4('(B) ITC Reversed (As per rules 42 & 43)', { igst: 0, cgst: 0, sgst: 0, cess: 0 }),
        c: row4('(C) Net ITC Available (4A - 4B)', itc.net),
        d2: row4('(D)(2) Ineligible ITC: tax charged by unregistered suppliers', itc.ineligible),
      },
      interestLateFee: { interest: 0, lateFee: 0 },
      table5: { exemptNilNonGstInward: { interState: 0, intraState: 0 } },
      table61: {
        taxPayable: {
          cgst: r2(outCgst - itc.net.cgst),
          sgst: r2(outSgst - itc.net.sgst),
          igst: r2(outIgst - itc.net.igst),
        },
      },
    };
  }

  // ─── GST analytics ────────────────────────────────────────────

  async getGstAnalytics(companyId: number, startDateStr?: string, endDateStr?: string) {
    const { startDate, endDate } = this.resolvePeriod(startDateStr, endDateStr);
    const { docs: sales } = await this.loadDocs('SALE', companyId, startDate, endDate);
    const { docs: purchases } = await this.loadDocs('PURCHASE', companyId, startDate, endDate);

    const hsnSummary = (docs: NormDoc[]) => {
      const map = new Map<string, any>();
      for (const d of docs) {
        for (const l of d.lines) {
          const code = l.hsn || '—';
          const h = map.get(code) || { hsnCode: code, hsn: code, uqc: l.uqc, carats: 0, pieces: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, tax: 0, count: 0 };
          h.carats += d.sign * l.carats;
          h.pieces += d.sign * l.pieces;
          h.taxable += d.sign * l.taxable;
          h.cgst += d.sign * l.cgst;
          h.sgst += d.sign * l.sgst;
          h.igst += d.sign * l.igst;
          h.count += 1;
          map.set(code, h);
        }
      }
      return Array.from(map.values()).map((h) => ({
        ...h,
        carats: Math.round(h.carats * 1000) / 1000,
        taxable: r2(h.taxable),
        cgst: r2(h.cgst),
        sgst: r2(h.sgst),
        igst: r2(h.igst),
        tax: r2(h.cgst + h.sgst + h.igst),
      }));
    };

    const partySummary = (docs: NormDoc[]) => {
      const map = new Map<string, any>();
      for (const d of docs) {
        const key = `${d.partyId}`;
        const p = map.get(key) || { partyName: d.partyName, gstin: d.gstin || 'URP', taxable: 0, cgst: 0, sgst: 0, igst: 0, tax: 0, count: 0 };
        p.taxable += d.sign * d.taxable;
        p.cgst += d.sign * d.cgst;
        p.sgst += d.sign * d.sgst;
        p.igst += d.sign * d.igst;
        p.count += 1;
        map.set(key, p);
      }
      return Array.from(map.values())
        .map((p) => ({ ...p, taxable: r2(p.taxable), cgst: r2(p.cgst), sgst: r2(p.sgst), igst: r2(p.igst), tax: r2(p.cgst + p.sgst + p.igst) }))
        .sort((a, b) => b.taxable - a.taxable);
    };

    const rateSummary = (docs: NormDoc[]) => {
      const map = new Map<number, any>();
      for (const d of docs) {
        for (const g of this.rateGroups(d)) {
          const r = map.get(g.rt) || { ratePct: g.rt, rate: `${g.rt}%`, taxable: 0, cgst: 0, sgst: 0, igst: 0, tax: 0 };
          r.taxable += d.sign * g.txval;
          r.cgst += d.sign * g.camt;
          r.sgst += d.sign * g.samt;
          r.igst += d.sign * g.iamt;
          map.set(g.rt, r);
        }
      }
      return Array.from(map.values())
        .sort((a, b) => a.ratePct - b.ratePct)
        .map((r) => ({ ...r, taxable: r2(r.taxable), cgst: r2(r.cgst), sgst: r2(r.sgst), igst: r2(r.igst), tax: r2(r.cgst + r.sgst + r.igst) }));
    };

    return {
      outward: { hsn: hsnSummary(sales), party: partySummary(sales), rate: rateSummary(sales) },
      inward: { hsn: hsnSummary(purchases), party: partySummary(purchases), rate: rateSummary(purchases) },
    };
  }
}

