import { Injectable, Inject } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { ReportService } from '../report/report.service';

const fmtInr = (n: number) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

@Injectable()
export class ReportValidationService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  @Inject(ReportService)
  private readonly reportService!: ReportService;

  // 1. Run Health Checks & Reconciliation
  async runHealthChecks(companyId: number) {
    const checks: any[] = [];
    let overallStatus: 'PASS' | 'WARNING' | 'FAIL' = 'PASS';
    const fail = () => { overallStatus = 'FAIL'; };
    const warn = () => { if (overallStatus !== 'FAIL') overallStatus = 'WARNING'; };

    try {
      // A. Trial Balance checks — compared exactly. Opening balances are never
      //    netted into one side (that hid any opening difference and reported PASS).
      const tb: any = await this.reportService.getTrialBalance(companyId);

      // A1. Every posted voucher must have equal debits and credits.
      const postingDiff = Math.abs(Number(tb.postingDifference || 0));
      const postingStatus = postingDiff < 0.01 ? 'PASS' : 'FAIL';
      if (postingStatus === 'FAIL') fail();
      checks.push({
        name: 'Voucher Postings Balance',
        description: 'Total debits posted to the ledger must equal total credits posted.',
        status: postingStatus,
        details: `Posted Debit: ${fmtInr(tb.postingTotalDebit)}, Posted Credit: ${fmtInr(tb.postingTotalCredit)}. Difference: ${fmtInr(postingDiff)}`
      });

      // A2. Opening balances must agree (Dr = Cr).
      const openingDiff = Math.abs(Number(tb.openingDifference || 0));
      const openingStatus = openingDiff < 0.01 ? 'PASS' : 'FAIL';
      if (openingStatus === 'FAIL') fail();
      checks.push({
        name: 'Opening Balances Agree',
        description: 'Ledger opening balances on the debit side must equal those on the credit side.',
        status: openingStatus,
        details: `Opening Debit: ${fmtInr(tb.openingTotalDebit)}, Opening Credit: ${fmtInr(tb.openingTotalCredit)}. Difference in opening balances: ${fmtInr(openingDiff)}`
      });

      // A3. Trial Balance of ledger closing balances, without any balancing line.
      const ledgerDebit = Number(tb.ledgerTotalDebit || 0);
      const ledgerCredit = Number(tb.ledgerTotalCredit || 0);
      const netVariance = Math.round(Math.abs(ledgerDebit - ledgerCredit) * 100) / 100;
      const tbStatus = netVariance < 0.01 ? 'PASS' : 'FAIL';
      if (tbStatus === 'FAIL') fail();
      checks.push({
        name: 'Trial Balance Equation',
        description: 'Total debit balances must match total credit balances across all ledgers.',
        status: tbStatus,
        details: `Debit: ${fmtInr(ledgerDebit)}, Credit: ${fmtInr(ledgerCredit)}. Variance: ${fmtInr(netVariance)}`
      });

      // A4. Saved vouchers that never reached the ledger.
      const unposted = Number(tb.unpostedVoucherCount || 0);
      const unpostedStatus = unposted === 0 ? 'PASS' : 'FAIL';
      if (unpostedStatus === 'FAIL') fail();
      const unpostedList = (tb.unpostedVouchers || []).slice(0, 5).map((v: any) => `${v.voucherTypeLabel} ${v.voucherNumber}`).join(', ');
      checks.push({
        name: 'Vouchers Posted to Ledger',
        description: 'Every saved invoice and posted voucher must have general ledger entries.',
        status: unpostedStatus,
        details: unposted === 0
          ? 'All saved vouchers have ledger postings.'
          : `Vouchers without ledger postings: ${unposted} (${unpostedList}${unposted > 5 ? ', …' : ''})`
      });

      // B. Cash Ledger Control Check
      const cashAccts = await this.prisma.account.findMany({
        where: { companyId, accountGroup: { groupName: { contains: 'Cash' } }, isDeleted: false }
      });
      let cashMismatches = 0;
      let cashTotalStr = '';
      for (const cash of cashAccts) {
        const ledger: any = await this.reportService.getLedger(companyId, cash.id);
        if (!ledger) continue;
        const statements = ledger.statements || [];
        const runningSum = statements.reduce((acc: number, cur: any) => {
          return acc + (cur.debitCreditType === 'DEBIT' ? Number(cur.amount) : -Number(cur.amount));
        }, 0);
        const netExpected = Number(ledger.openingBalance || 0) + runningSum;
        const currentBalance = Number(ledger.closingBalance || 0);
        if (Math.abs(netExpected - currentBalance) > 0.05) {
          cashMismatches++;
        }
        cashTotalStr += `${cash.accountName}: Ledger ${fmtInr(Math.abs(currentBalance))} ${currentBalance < 0 ? 'Cr' : 'Dr'}. `;
      }
      const cashStatus = cashMismatches === 0 ? 'PASS' : 'WARNING';
      if (cashStatus === 'WARNING') warn();
      checks.push({
        name: 'Cash Register Audit',
        description: 'Cross-check cash ledger running sums against physical balances.',
        status: cashStatus,
        details: cashTotalStr || 'No active cash accounts found.'
      });

      // C. Outstanding receivables/payables vs party balances
      const outstandingReceivables = (await this.reportService.getOutstanding(companyId, 'RECEIVABLE')) || [];
      const outstandingPayables = (await this.reportService.getOutstanding(companyId, 'PAYABLE')) || [];

      const partyAccts = await this.prisma.account.findMany({
        where: {
          companyId,
          isDeleted: false,
          accountGroup: {
            OR: [
              { groupName: { contains: 'Debtors' } },
              { groupName: { contains: 'Creditors' } },
              { groupName: { contains: 'debtors' } },
              { groupName: { contains: 'creditors' } }
            ]
          }
        },
        include: { accountGroup: true }
      });

      const tbById = new Map<number, any>((tb.rows || []).map((r: any) => [r.accountId, r]));
      let outstandingMismatches = 0;
      let partyCheckCount = 0;

      for (const party of partyAccts) {
        const ledgerBal = Number(tbById.get(party.id)?.closingBalance || 0);

        let outstandingTotal = 0;
        const isCreditor = party.accountGroup?.groupName.toLowerCase().includes('creditors');

        if (isCreditor) {
          const entry = outstandingPayables.find((e: any) => e.id === party.id || e.accountName === party.accountName);
          outstandingTotal = Number(entry?.totalOutstanding || 0);
        } else {
          const entry = outstandingReceivables.find((e: any) => e.id === party.id || e.accountName === party.accountName);
          outstandingTotal = Number(entry?.totalOutstanding || 0);
        }

        // Only audit parties that have open invoices or active ledger balances
        if (Math.abs(ledgerBal) > 0.01 || outstandingTotal > 0.01) {
          partyCheckCount++;
          // Compare ledger magnitude with open bill outstanding amount
          if (Math.abs(Math.abs(ledgerBal) - Math.abs(outstandingTotal)) > 0.05) {
            outstandingMismatches++;
          }
        }
      }

      const outstandingCheckStatus = outstandingMismatches === 0 ? 'PASS' : 'WARNING';
      if (outstandingCheckStatus === 'WARNING') warn();
      checks.push({
        name: 'Party Ledger Reconciliation',
        description: 'Verify party-wise outstanding aging matches ledger balances.',
        status: outstandingCheckStatus,
        details: partyCheckCount > 0
          ? `Checked ${partyCheckCount} active party accounts. Mismatches detected: ${outstandingMismatches}`
          : 'No party accounts with balances or open bills.'
      });

      // E. Ledger references & missing links
      const missingVouchers = await this.prisma.generalLedgerEntry.count({
        where: { companyId, sourceVoucherId: 0 }
      });
      const missingLinksStatus = missingVouchers === 0 ? 'PASS' : 'FAIL';
      if (missingLinksStatus === 'FAIL') fail();
      checks.push({
        name: 'Voucher Source Reference',
        description: 'Check for general ledger postings missing valid source voucher links.',
        status: missingLinksStatus,
        details: `Postings missing voucher links: ${missingVouchers}`
      });

      // F. Negative Balances (cash / bank ledgers in credit)
      let negativeBalCount = 0;
      const negativeNames: string[] = [];
      for (const r of tb.rows || []) {
        const nm = String(r.accountName || '').toLowerCase();
        const grp = String(r.groupName || '').toLowerCase();
        const isCashBank = nm.includes('cash') || nm.includes('bank') || grp.includes('cash') || grp.includes('bank');
        if (isCashBank && Number(r.closingBalance || 0) < -0.005) {
          negativeBalCount++;
          negativeNames.push(r.accountName);
        }
      }
      const negativeStatus = negativeBalCount === 0 ? 'PASS' : 'WARNING';
      if (negativeStatus === 'WARNING') warn();
      checks.push({
        name: 'Account Negative Balance',
        description: 'Checks for negative balances in cash or bank accounts.',
        status: negativeStatus,
        details: `Negative cash/bank accounts detected: ${negativeBalCount}${negativeNames.length ? ` (${negativeNames.join(', ')})` : ''}`
      });

    } catch (e: any) {
      overallStatus = 'FAIL';
      checks.push({
        name: 'System Validation Engine',
        description: 'Real-time diagnostic run failed.',
        status: 'FAIL',
        details: e.message || 'Unknown execution error'
      });
    }

    // Overall PASS only when every single check passed.
    const failed = checks.filter(c => c.status === 'FAIL').length;
    const warnings = checks.filter(c => c.status === 'WARNING').length;
    if (failed > 0) overallStatus = 'FAIL';
    else if (warnings > 0) overallStatus = 'WARNING';

    return {
      success: true,
      status: overallStatus,
      summary: overallStatus === 'PASS'
        ? 'All report validations and reconciliations passed successfully.'
        : `${failed} check(s) failed, ${warnings} warning(s).`,
      checks
    };
  }

  // 2. Fetch past validation history
  async getValidationHistory(companyId: number) {
    const list = await this.prisma.reportValidationLog.findMany({
      where: { companyId },
      orderBy: { validationDate: 'desc' }
    });
    return list.map(l => ({
      ...l,
      details: JSON.parse(l.detailsJson)
    }));
  }

  // 3. Generate Certificate
  // Status, summary and details are recomputed here instead of being trusted from
  // the caller, so a PASS certificate can only be issued while every check passes.
  async generateCertificate(companyId: number, payload: { checkType: string; status: string; summary: string; certifiedBy: string; details: any }) {
    const certifiedBy = String(payload.certifiedBy || '').trim();
    if (!certifiedBy) {
      return { success: false, error: 'Enter the name of the person certifying this validation.' };
    }

    const run = await this.runHealthChecks(companyId);
    const notPassing = (run.checks || []).filter((c: any) => c.status !== 'PASS');
    if (String(payload.status || '').toUpperCase() === 'PASS' && run.status !== 'PASS') {
      return {
        success: false,
        error: `Cannot certify as PASS: ${notPassing.length} check(s) do not pass (${notPassing.map((c: any) => c.name).join(', ')}). Re-run the health check.`,
      };
    }

    const certNo = `CERT/${new Date().getFullYear()}/VAL-${Math.floor(100000 + Math.random() * 900000)}`;
    const record = await this.prisma.reportValidationLog.create({
      data: {
        companyId,
        checkType: payload.checkType,
        status: run.status,
        summary: String(run.summary || '').slice(0, 255),
        detailsJson: JSON.stringify(run.checks),
        certifiedBy: certifiedBy.slice(0, 50),
        certificateNo: certNo
      }
    });
    return { success: true, certificateNo: certNo, logId: record.id, status: run.status };
  }
}
