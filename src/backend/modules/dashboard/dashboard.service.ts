// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Dashboard Service
// Phase 15.1: Real-time telemetry calculations
//
// Definitions shared with MIS / Analytics / Outstanding (report-helpers):
//  • Sales / Purchases = taxable value (ex-GST), net of returns and credit
//    notes, converted to INR with each document's own exchange rate.
//  • Receivables / Payables = bill-wise open amounts, returns and credit
//    notes negative, opening balances included; USD documents are shown
//    in USD on their own tile and converted (never added as-is) elsewhere.
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { IDashboardKpiSummary, IBusinessAnalyticsData } from '../../../shared/types/dashboard.types';
import {
  POSTED_INVOICE_STATUSES,
  r2,
  docRate,
  saleSign,
  purchaseSign,
  headerTaxable,
  lineTaxable,
  todayDateRange,
  dateKey,
  localTodayKey,
  daysSince,
  loadOutstandingDocs,
  isOverdue,
  OutstandingDoc,
} from '../report/services/report-helpers';

interface SideTotals {
  total: number;
  pending: number;
  pendingCount: number;
  done: number;
  overdueAmount: number;
}

/** Tile figures for one side of the books, split by document currency. */
function sideTotals(docs: OutstandingDoc[], now: Date) {
  const blank = (): SideTotals => ({ total: 0, pending: 0, pendingCount: 0, done: 0, overdueAmount: 0 });
  const inr = blank();
  const usd = blank();
  const combined = blank(); // everything in INR at document rates

  for (const d of docs) {
    const bucket = d.currency === 'USD' ? usd : inr;
    bucket.total += d.netAmount;
    bucket.pending += d.outstanding;
    combined.total += d.netInr;
    combined.pending += d.outstandingInr;
    if (d.outstanding > 0.005 && !d.isOpening) {
      bucket.pendingCount++;
      combined.pendingCount++;
    }
    if (isOverdue(d, now)) {
      bucket.overdueAmount += d.outstanding;
      combined.overdueAmount += d.outstandingInr;
    }
  }
  const finish = (t: SideTotals): SideTotals => ({
    total: r2(t.total),
    pending: r2(t.pending),
    pendingCount: t.pendingCount,
    done: r2(t.total - t.pending),
    // Overdue can never exceed what is still open.
    overdueAmount: r2(Math.max(0, Math.min(t.overdueAmount, t.pending))),
  });
  return { inr: finish(inr), usd: finish(usd), combined: finish(combined) };
}

@Injectable()
export class DashboardService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  async getDashboardTelemetry(
    companyId: number,
    financialYearId?: number,
    userId?: number
  ): Promise<IDashboardKpiSummary> {
    // 1. User & Company Info
    const user = userId ? await this.prisma.user.findUnique({ where: { id: userId } }) : null;
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    let fy = financialYearId
      ? await this.prisma.financialYear.findUnique({ where: { id: financialYearId } })
      : null;

    if (!fy || fy.companyId !== companyId) {
      fy = (await this.prisma.financialYear.findFirst({ where: { companyId, isActive: true, isClosed: false } }))
        || (await this.prisma.financialYear.findFirst({ where: { companyId, isClosed: false }, orderBy: { fromDate: 'asc' } }));
    }

    const fyLabel = fy
      ? `${new Date(fy.fromDate).getFullYear()}-${new Date(fy.toDate).getFullYear().toString().slice(-2)}`
      : '—';

    const now = new Date();
    const todayKey = localTodayKey(now);
    const todayRange = todayDateRange(now);

    // 2. Receivables & Payables (DASH-04): bill-wise, returns / credit notes
    // negative, opening balances included, USD kept in USD on its own tile.
    const [recv, pay] = await Promise.all([
      loadOutstandingDocs(this.prisma, companyId, 'RECEIVABLE'),
      loadOutstandingDocs(this.prisma, companyId, 'PAYABLE'),
    ]);
    const recvTotals = sideTotals(recv.docs, now);
    const payTotals = sideTotals(pay.docs, now);

    // Accounts Master Count
    const accounts = await this.prisma.account.findMany({
      where: { companyId, isDeleted: false, status: 'ACTIVE' },
      select: { id: true, accountGroupId: true },
    });
    let customerCount = 0;
    let supplierCount = 0;
    accounts.forEach((acc: any) => {
      const kind = recv.groupKinds.get(acc.accountGroupId);
      if (kind === 'DEBTOR') customerCount++;
      else if (kind === 'CREDITOR') supplierCount++;
    });

    // Today's sales / purchases (DASH-01): by document date only (a back-dated
    // bill entered today is not today's sale), ex-GST, net of returns, in INR.
    const amountSelect = {
      invoiceType: true, netAmount: true, totalCgst: true, totalSgst: true, totalIgst: true,
      totalCess: true, roundOff: true, transactionCurrency: true, exchangeRate: true,
    };
    const salesToday: any[] = await (this.prisma as any).saleInvoice.findMany({
      where: { companyId, isDeleted: false, status: { in: POSTED_INVOICE_STATUSES }, invoiceDate: todayRange },
      select: amountSelect,
    });
    const purchasesToday: any[] = await (this.prisma as any).purchaseInvoice.findMany({
      where: { companyId, isDeleted: false, status: { in: POSTED_INVOICE_STATUSES }, invoiceDate: todayRange },
      select: amountSelect,
    });
    const salesTodayValue = r2(salesToday.reduce((s, inv) => s + saleSign(inv.invoiceType) * headerTaxable(inv) * docRate(inv), 0));
    const purchaseTodayValue = r2(purchasesToday.reduce((s, inv) => s + purchaseSign(inv.invoiceType) * headerTaxable(inv) * docRate(inv), 0));
    const salesTodayCount = salesToday.filter((s) => s.invoiceType === 'SALE_INVOICE').length;
    const purchaseTodayCount = purchasesToday.filter((p) => p.invoiceType === 'PURCHASE_INVOICE').length;

    // Cash & Bank account balances
    const cashBankAccounts = await this.prisma.account.findMany({
      where: {
        companyId,
        isDeleted: false,
      },
      select: {
        id: true,
        accountName: true,
        openingBalanceAmount: true,
        openingBalanceType: true,
        accountGroup: { select: { groupName: true } },
      },
    });

    const glSums = await this.prisma.generalLedgerEntry.groupBy({
      by: ['accountId', 'debitCreditType'],
      where: { companyId },
      _sum: { amount: true }
    });

    const usdGlEntries = await this.prisma.generalLedgerEntry.findMany({
      where: {
        companyId,
        account: {
          OR: [
            { accountName: { contains: 'USD' } },
            { accountName: { contains: 'usd' } },
          ]
        }
      },
      select: {
        accountId: true,
        debitCreditType: true,
        amount: true,
        originalAmount: true,
      }
    });

    let finalCashNetBalance = 0;
    let finalCashUsdBalance = 0;
    let finalBankNetBalance = 0;
    let finalBankUsdBalance = 0;

    cashBankAccounts.forEach((acc: any) => {
      const opening = Number(acc.openingBalanceAmount || 0);
      const isOpeningDebit = acc.openingBalanceType === 'DEBIT';

      const groupName = (acc.accountGroup?.groupName || '').toLowerCase();
      const accName = (acc.accountName || '').toLowerCase();
      const isUsd = accName.includes('usd') || (acc as any).currency === 'USD';

      let debitSum = 0;
      let creditSum = 0;

      if (isUsd) {
        const accUsdGles = usdGlEntries.filter((e: any) => e.accountId === acc.id);
        for (const e of accUsdGles) {
          const val = e.originalAmount !== null && e.originalAmount !== undefined ? Number(e.originalAmount) : Number(e.amount);
          if (e.debitCreditType === 'DEBIT') debitSum += val;
          else creditSum += val;
        }
      } else {
        const accountGL = glSums.filter((e: any) => e.accountId === acc.id);
        debitSum = Number(accountGL.find((e: any) => e.debitCreditType === 'DEBIT')?._sum?.amount || 0);
        creditSum = Number(accountGL.find((e: any) => e.debitCreditType === 'CREDIT')?._sum?.amount || 0);
      }

      const balance = isOpeningDebit ? (opening + debitSum - creditSum) : (-opening + debitSum - creditSum);

      if (groupName.includes('cash') || accName.includes('cash')) {
        if (isUsd) {
          finalCashUsdBalance += balance;
        } else {
          finalCashNetBalance += balance;
        }
      } else if (groupName.includes('bank') || accName.includes('bank') || accName.includes('hdfc') || accName.includes('icici') || accName.includes('sbi') || accName.includes('axis') || accName.includes('kotak')) {
        if (isUsd) {
          finalBankUsdBalance += balance;
        } else {
          finalBankNetBalance += balance;
        }
      }
    });

    // Today's cash / bank receipts and payments (DASH-02 / DASH-03): today's
    // vouchers only, USD vouchers converted at their own rate.
    const todaysVouchers = await this.prisma.cashBankVoucher.findMany({
      where: { companyId, isDeleted: false, voucherDate: todayRange },
      select: { transactionType: true, amount: true, transactionCurrency: true, exchangeRate: true, voucherDate: true },
    });

    let cashReceiptsToday = 0;
    let cashPaymentsToday = 0;
    let bankReceiptsToday = 0;
    let bankPaymentsToday = 0;

    todaysVouchers.forEach((v: any) => {
      if (dateKey(v.voucherDate) !== todayKey) return;
      const amt = Number(v.amount || 0) * docRate(v);
      if (v.transactionType === 'CASH_RECEIPT') cashReceiptsToday += amt;
      if (v.transactionType === 'CASH_PAYMENT') cashPaymentsToday += amt;
      if (v.transactionType === 'BANK_RECEIPT') bankReceiptsToday += amt;
      if (v.transactionType === 'BANK_PAYMENT') bankPaymentsToday += amt;
    });

    // 3. Stock Telemetry
    // Valuation reads the packet's own base-currency cost. It used to rebuild
    // the currency by joining back to the originating purchase invoice and fell
    // back to a hardcoded rate of 89 — and that fallback tested
    // targetSaleRateCurrency, which was not even selected here, so it was always
    // undefined and every unlinked USD packet was valued 1:1 with the rupee.
    const packets = await this.prisma.stockPacket.findMany({
      where: { companyId, isDeleted: false },
      select: {
        id: true,
        caratWeight: true,
        currentStatus: true,
        certificateNumber: true,
        totalCost: true,
        totalCostInr: true,
        costExchangeRate: true,
        costCurrency: true,
        currentOwnership: true,
      },
    });

    let totalCarats = 0;
    let totalPackets = 0;
    let availablePackets = 0;
    let heldPackets = 0;
    let certifiedCount = 0;
    let nonCertifiedCount = 0;
    let totalValuation = 0;

    // On hand = Available + Hold + Job Work, company-owned (same as the Stock Report, STK-11).
    const onHandPackets = (packets as any[]).filter(
      (p) => ['AVAILABLE', 'HOLD', 'ON_HOLD', 'JOB_WORK'].includes(p.currentStatus) && p.currentOwnership !== 'SUPPLIER_MEMO',
    );
    totalPackets = onHandPackets.length;
    onHandPackets.forEach((p: any) => {
      const wt = Number(p.caratWeight || 0);
      // Prefer the stored base-currency cost; fall back to converting the
      // as-entered figure for packets written before the currency columns.
      const priceInr =
        p.totalCostInr != null
          ? Number(p.totalCostInr)
          : Number(p.totalCost || 0) * (p.costCurrency === 'USD' ? Number(p.costExchangeRate) || 1 : 1);

      totalCarats += wt;
      totalValuation += priceInr;

      if (p.currentStatus === 'AVAILABLE') availablePackets++;
      if (p.currentStatus === 'HOLD' || p.currentStatus === 'ON_HOLD' || p.currentStatus === 'RESERVED') heldPackets++;

      if (p.certificateNumber && p.certificateNumber.trim() !== '') {
        certifiedCount++;
      } else {
        nonCertifiedCount++;
      }
    });

    // 4. Concurrent Sessions
    const activeSessionsCount = await this.prisma.userSession.count({
      where: { isActive: true },
    });

    return {
      header: {
        companyName: company?.companyName || '',
        companyLogo: company?.logoPath || undefined,
        userName: user?.fullName || '',
        userRole: user?.isSuperAdmin ? 'Super Administrator' : user?.designation || '',
        financialYearLabel: fyLabel,
        lastLoginAt: user?.lastLoginAt || undefined,
      },
      receivables: {
        total: recvTotals.combined.total,
        pending: recvTotals.combined.pending,
        pendingCount: recvTotals.combined.pendingCount,
        doneReceived: recvTotals.combined.done,
        receivedToday: r2(cashReceiptsToday + bankReceiptsToday),
        overdueAmount: recvTotals.combined.overdueAmount,
      },
      receivablesInr: {
        total: recvTotals.inr.total,
        pending: recvTotals.inr.pending,
        pendingCount: recvTotals.inr.pendingCount,
        doneReceived: recvTotals.inr.done,
        overdueAmount: recvTotals.inr.overdueAmount,
      },
      receivablesUsd: {
        total: recvTotals.usd.total,
        pending: recvTotals.usd.pending,
        pendingCount: recvTotals.usd.pendingCount,
        doneReceived: recvTotals.usd.done,
        overdueAmount: recvTotals.usd.overdueAmount,
      },
      payables: {
        total: payTotals.combined.total,
        pending: payTotals.combined.pending,
        pendingCount: payTotals.combined.pendingCount,
        donePaid: payTotals.combined.done,
        paidToday: r2(cashPaymentsToday + bankPaymentsToday),
        overdueAmount: payTotals.combined.overdueAmount,
      },
      payablesInr: {
        total: payTotals.inr.total,
        pending: payTotals.inr.pending,
        pendingCount: payTotals.inr.pendingCount,
        donePaid: payTotals.inr.done,
        overdueAmount: payTotals.inr.overdueAmount,
      },
      payablesUsd: {
        total: payTotals.usd.total,
        pending: payTotals.usd.pending,
        pendingCount: payTotals.usd.pendingCount,
        donePaid: payTotals.usd.done,
        overdueAmount: payTotals.usd.overdueAmount,
      },
      stock: {
        totalCarats: Number(totalCarats.toFixed(2)),
        totalPackets,
        availablePackets,
        heldPackets,
        certifiedCount,
        nonCertifiedCount,
        totalValuation,
      },
      todaySales: {
        totalValue: salesTodayValue,
        invoiceCount: salesTodayCount,
        noteCount: salesToday.length - salesTodayCount,
      },
      todayPurchases: {
        totalValue: purchaseTodayValue,
        billCount: purchaseTodayCount,
        noteCount: purchasesToday.length - purchaseTodayCount,
      },
      todayCash: {
        receipts: r2(cashReceiptsToday),
        payments: r2(cashPaymentsToday),
        netFlow: r2(cashReceiptsToday - cashPaymentsToday),
        netBalance: r2(finalCashNetBalance),
        usdBalance: r2(finalCashUsdBalance),
      },
      todayBank: {
        receipts: r2(bankReceiptsToday),
        payments: r2(bankPaymentsToday),
        netFlow: r2(bankReceiptsToday - bankPaymentsToday),
        netBalance: r2(finalBankNetBalance),
        usdBalance: r2(finalBankUsdBalance),
      },
      businessSummary: {
        customerCount,
        supplierCount,
        activeAccountCount: accounts.length,
        totalStockItems: totalPackets,
        activeSessionsCount,
      },
    };
  }

  async getBusinessAnalytics(companyId: number, monthsCount: number = 6): Promise<IBusinessAnalyticsData> {
    const now = new Date();
    const count = Number(monthsCount) === 12 ? 12 : 6;

    // 1. Fetch Sales Invoices & Items
    const salesInvoices = await this.prisma.saleInvoice.findMany({
      where: { companyId, isDeleted: false, status: { in: POSTED_INVOICE_STATUSES as any[] } },
      include: { customer: true, items: { include: { quality: true } } },
    });

    // 2. Fetch Purchase Invoices
    const purchaseInvoices = await this.prisma.purchaseInvoice.findMany({
      where: { companyId, isDeleted: false, status: { in: POSTED_INVOICE_STATUSES as any[] } },
      include: { supplier: true },
    });

    // 3. Fetch Stock Packets (aging profile, and the cost of the goods sold)
    const stockPackets = await this.prisma.stockPacket.findMany({
      where: { companyId, isDeleted: false },
      select: {
        id: true, createdAt: true, caratWeight: true, totalCost: true, totalCostInr: true,
        costCurrency: true, costExchangeRate: true, costPerCarat: true, costPerCaratInr: true, currentStatus: true, currentOwnership: true,
      },
    });
    const packetCostPerCt = new Map<number, number>();
    for (const p of stockPackets as any[]) {
      const perCt =
        p.costPerCaratInr != null
          ? Number(p.costPerCaratInr)
          : Number(p.costPerCarat || 0) * (p.costCurrency === 'USD' ? Number(p.costExchangeRate) || 1 : 1);
      packetCostPerCt.set(p.id, perCt);
    }

    // Monthly aggregates map for past rolling months (6 or 12)
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthKeyOf = (d: Date | string) => {
      const k = dateKey(d);
      const [y, m] = k.split('-').map(Number);
      return `${monthNames[m - 1]} ${String(y).slice(-2)}`;
    };
    const monthlySalesMap = new Map<string, { sales: number; count: number; cogs: number }>();
    const monthlyPurchaseMap = new Map<string, { purchases: number; count: number }>();

    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const mKey = `${monthNames[d.getMonth()]} ${d.getFullYear().toString().slice(-2)}`;
      monthlySalesMap.set(mKey, { sales: 0, count: 0, cogs: 0 });
      monthlyPurchaseMap.set(mKey, { purchases: 0, count: 0 });
    }

    const customerMap = new Map<string, { name: string; spent: number; count: number }>();
    const qualityMap = new Map<string, { carats: number; salesValue: number }>();

    salesInvoices.forEach((inv: any) => {
      const mKey = monthKeyOf(inv.invoiceDate || inv.createdAt);
      const sign = saleSign(inv.invoiceType);
      const rate = docRate(inv);
      // Ex-GST, net of returns, INR (same definition as the Dashboard).
      const net = sign * headerTaxable(inv) * rate;
      const isInvoice = inv.invoiceType === 'SALE_INVOICE';

      // Cost of the packets sold (returns put the cost back).
      let cogs = 0;
      (inv.items || []).forEach((it: any) => {
        if (it.stockPacketId && packetCostPerCt.has(it.stockPacketId)) {
          cogs += sign * Number(it.carats || 0) * (packetCostPerCt.get(it.stockPacketId) || 0);
        }
      });

      if (monthlySalesMap.has(mKey)) {
        const curr = monthlySalesMap.get(mKey)!;
        curr.sales += net;
        curr.cogs += cogs;
        if (isInvoice) curr.count += 1;
      }

      // Customer stats
      const custName = inv.customer?.accountName || '—';
      const custObj = customerMap.get(custName) || { name: custName, spent: 0, count: 0 };
      custObj.spent += net;
      if (isInvoice) custObj.count += 1;
      customerMap.set(custName, custObj);

      // Quality stats
      (inv.items || []).forEach((it: any) => {
        const qName = it.quality?.qualityName || '—';
        const qObj = qualityMap.get(qName) || { carats: 0, salesValue: 0 };
        qObj.carats += sign * Number(it.carats || 0);
        qObj.salesValue += sign * lineTaxable(it) * rate;
        qualityMap.set(qName, qObj);
      });
    });

    const supplierMap = new Map<string, { name: string; purchased: number; count: number }>();

    purchaseInvoices.forEach((inv: any) => {
      const mKey = monthKeyOf(inv.invoiceDate || inv.createdAt);
      const net = purchaseSign(inv.invoiceType) * headerTaxable(inv) * docRate(inv);
      const isBill = inv.invoiceType === 'PURCHASE_INVOICE';

      if (monthlyPurchaseMap.has(mKey)) {
        const curr = monthlyPurchaseMap.get(mKey)!;
        curr.purchases += net;
        if (isBill) curr.count += 1;
      }

      // Supplier stats
      const suppName = inv.supplier?.accountName || '—';
      const suppObj = supplierMap.get(suppName) || { name: suppName, purchased: 0, count: 0 };
      suppObj.purchased += net;
      if (isBill) suppObj.count += 1;
      supplierMap.set(suppName, suppObj);
    });

    // Build array structures
    const monthlySalesTrend = Array.from(monthlySalesMap.entries()).map(([month, val]) => ({
      month,
      sales: r2(val.sales),
      invoices: val.count,
    }));

    const monthlyPurchaseTrend = Array.from(monthlyPurchaseMap.entries()).map(([month, val]) => ({
      month,
      purchases: r2(val.purchases),
      bills: val.count,
    }));

    // Gross profit = ex-GST sales minus the cost of the packets sold (ANA-01).
    // It used to be max(0, sales - purchases), so a month in which more stock
    // was bought than sold always showed ₹0 / 0%.
    const monthlyProfitTrend = Array.from(monthlySalesMap.entries()).map(([month, val], idx) => {
      const profit = val.sales - val.cogs;
      const marginPct = val.sales !== 0 ? (profit / val.sales) * 100 : 0;
      return {
        month,
        grossRevenue: r2(val.sales),
        purchaseCost: monthlyPurchaseTrend[idx]?.purchases || 0,
        costOfSales: r2(val.cogs),
        grossProfit: r2(profit),
        marginPct: Number(marginPct.toFixed(1)),
      };
    });

    // Stock Aging breakdown (unsold stock, valued in INR)
    const agingBuckets = {
      '0-30 Days': { carats: 0, count: 0, value: 0 },
      '31-60 Days': { carats: 0, count: 0, value: 0 },
      '61-90 Days': { carats: 0, count: 0, value: 0 },
      '90+ Days': { carats: 0, count: 0, value: 0 },
    };

    stockPackets.forEach((pkt: any) => {
      if (!['AVAILABLE', 'HOLD', 'JOB_WORK'].includes(pkt.currentStatus) || pkt.currentOwnership === 'SUPPLIER_MEMO') return;
      const ageDays = Math.max(0, daysSince(pkt.createdAt, now));
      const c = Number(pkt.caratWeight || 0);
      const v =
        pkt.totalCostInr != null
          ? Number(pkt.totalCostInr)
          : Number(pkt.totalCost || 0) * (pkt.costCurrency === 'USD' ? Number(pkt.costExchangeRate) || 1 : 1);

      const bucket =
        ageDays <= 30 ? agingBuckets['0-30 Days']
        : ageDays <= 60 ? agingBuckets['31-60 Days']
        : ageDays <= 90 ? agingBuckets['61-90 Days']
        : agingBuckets['90+ Days'];
      bucket.carats += c;
      bucket.count += 1;
      bucket.value += v;
    });

    const stockAgingProfile = Object.entries(agingBuckets).map(([range, val]) => ({
      range,
      carats: Number(val.carats.toFixed(2)),
      count: val.count,
      value: r2(val.value),
    }));

    const qualityWiseShare = Array.from(qualityMap.entries()).map(([qualityName, val]) => ({
      qualityName,
      carats: Number(val.carats.toFixed(2)),
      salesValue: r2(val.salesValue),
    })).sort((a, b) => b.salesValue - a.salesValue);

    const topCustomers = Array.from(customerMap.values())
      .map((c) => ({ customerName: c.name, totalSpent: r2(c.spent), invoiceCount: c.count }))
      .sort((a, b) => b.totalSpent - a.totalSpent)
      .slice(0, 5);

    const topSuppliers = Array.from(supplierMap.values())
      .map((s) => ({ supplierName: s.name, totalPurchased: r2(s.purchased), billCount: s.count }))
      .sort((a, b) => b.totalPurchased - a.totalPurchased)
      .slice(0, 5);

    return {
      monthlySalesTrend,
      monthlyPurchaseTrend,
      monthlyProfitTrend,
      stockAgingProfile,
      qualityWiseShare,
      topCustomers,
      topSuppliers,
    };
  }
}
