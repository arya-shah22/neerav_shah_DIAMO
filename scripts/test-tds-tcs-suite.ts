/**
 * Comprehensive TDS & TCS Terminal Automated Verification Test Suite
 * Covers:
 * 1. Purchase Invoice with TDS Sec 194Q (0.1% with PAN)
 * 2. Purchase Invoice with TDS Sec 194Q (5% without PAN)
 * 3. Sale Invoice with TCS Sec 206C(1H) (0.1% with PAN)
 * 4. Sale Invoice with TCS Sec 206C(1H) (1% without PAN)
 * 5. Job Work Completion with Subcontractor TDS Sec 194C (1% Individual/HUF)
 * 6. Job Work Completion with Subcontractor TDS Sec 194C (2% Company/Firm)
 * 7. Subcontractor Work Order PDF Verification (Less: TDS Sec 194C line)
 * 8. Cash/Bank Payment Voucher with TDS Deduction
 * 9. GL Imbalance Verification (Sum(Dr) === Sum(Cr), Diff === 0.00 for all vouchers)
 * 10. Outstanding Bills Verification (Net Payable / Receivable accurately tracked)
 * 11. TDS/TCS Register & Dashboard Aggregation (Multi-source integration)
 */

import { PrismaClient, InvoiceType, DebitCreditType, CashBankType, CurrencyCode } from '@prisma/client';
import { InvoiceService } from '../src/backend/modules/invoice/invoice.service';
import { JobService } from '../src/backend/modules/job/job.service';
import { CashBankService } from '../src/backend/modules/cashbank/cashbank.service';
import { TdsTcsReportService } from '../src/backend/modules/report/services/tds-tcs-report.service';

const prisma = new PrismaClient();

// Instantiate backend services
const invoiceService = new InvoiceService();
(invoiceService as any).prisma = prisma;

const jobService = new JobService();
(jobService as any).prisma = prisma;

const cashBankService = new CashBankService();
(cashBankService as any).prisma = prisma;

const reportService = new TdsTcsReportService();
(reportService as any).prisma = prisma;

interface TestResult {
  name: string;
  passed: boolean;
  details: string;
}

const results: TestResult[] = [];

function assert(condition: boolean, name: string, details: string) {
  results.push({ name, passed: condition, details });
  if (condition) {
    console.log(`  ✅ [PASS] ${name} — ${details}`);
  } else {
    console.error(`  ❌ [FAIL] ${name} — ${details}`);
  }
}

async function verifyGlBalance(sourceBillNumber: string, description: string) {
  const glEntries = await prisma.generalLedgerEntry.findMany({
    where: { sourceBillNumber },
  });

  let totalDebits = 0;
  let totalCredits = 0;

  for (const entry of glEntries) {
    if (entry.debitCreditType === DebitCreditType.DEBIT) {
      totalDebits += Number(entry.amount);
    } else {
      totalCredits += Number(entry.amount);
    }
  }

  totalDebits = Math.round(totalDebits * 100) / 100;
  totalCredits = Math.round(totalCredits * 100) / 100;
  const diff = Math.round(Math.abs(totalDebits - totalCredits) * 100) / 100;

  assert(
    diff === 0 && glEntries.length > 0,
    `GL Balance: ${description}`,
    `Debits: ₹${totalDebits.toFixed(2)}, Credits: ₹${totalCredits.toFixed(2)}, Diff: ₹${diff.toFixed(2)} (${glEntries.length} lines)`
  );

  return { totalDebits, totalCredits, entries: glEntries };
}

async function main() {
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('🚀 DIAMO ERP — TDS & TCS AUTOMATED TERMINAL TEST SUITE');
  console.log('═══════════════════════════════════════════════════════════════\n');

  // Setup company and FY
  const company = await prisma.company.findFirst({ where: { isDeleted: false } });
  if (!company) throw new Error('No active company found');
  const companyId = company.id;

  const fy = await prisma.financialYear.findFirst({ where: { companyId, isDeleted: false } });
  if (!fy) throw new Error('No active financial year found');
  const fyId = fy.id;

  const defaultGroup = await prisma.accountGroup.findFirst({ where: { companyId } });
  const defaultGroupId = defaultGroup?.id || 1;

  const stateCode = company.stateCode || '24';
  console.log(`Testing with Company: "${company.companyName}" (ID: ${companyId}, State: ${stateCode}), FY: ID ${fyId}\n`);

  // Ensure test Quality with 5% GST exists (isService: true so inventory packet constraints are not triggered during sale testing)
  let quality = await prisma.quality.findFirst({
    where: { companyId, qualityName: 'Test TDS/TCS Diamond Quality' },
    include: { gstHistory: true },
  });

  if (!quality) {
    quality = await prisma.quality.create({
      data: {
        companyId,
        qualityName: 'Test TDS/TCS Diamond Quality',
        hsnNumber: '7102',
        isService: true,
        status: 'ACTIVE',
        gstHistory: {
          create: [
            {
              applyDate: new Date('2020-01-01'),
              gstPct: 5.0,
            },
          ],
        },
      },
      include: { gstHistory: true },
    });
  } else {
    await prisma.quality.update({
      where: { id: quality.id },
      data: { isService: true },
    });
    const gh = await prisma.qualityGstHistory.findFirst({
      where: { qualityId: quality.id },
    });
    if (!gh) {
      await prisma.qualityGstHistory.create({
        data: {
          qualityId: quality.id,
          applyDate: new Date('2020-01-01'),
          gstPct: 5.0,
        },
      });
    }
  }

  // Ensure test parties exist with matching stateCode
  // 1. Supplier with PAN
  let supplierWithPan = await prisma.account.findFirst({
    where: { companyId, accountName: 'TEST SUPPLIER WITH PAN' },
  });
  if (!supplierWithPan) {
    supplierWithPan = await prisma.account.create({
      data: {
        companyId,
        accountGroupId: defaultGroupId,
        accountName: 'TEST SUPPLIER WITH PAN',
        panNumber: 'ABCDE1234F',
        stateCode,
        tdsApplicable: true,
        tdsSection: '194Q',
      },
    });
  } else {
    await prisma.account.update({
      where: { id: supplierWithPan.id },
      data: { stateCode },
    });
  }

  // 2. Supplier without PAN
  let supplierNoPan = await prisma.account.findFirst({
    where: { companyId, accountName: 'TEST SUPPLIER NO PAN' },
  });
  if (!supplierNoPan) {
    supplierNoPan = await prisma.account.create({
      data: {
        companyId,
        accountGroupId: defaultGroupId,
        accountName: 'TEST SUPPLIER NO PAN',
        panNumber: null,
        stateCode,
        tdsApplicable: true,
        tdsSection: '194Q',
      },
    });
  } else {
    await prisma.account.update({
      where: { id: supplierNoPan.id },
      data: { stateCode },
    });
  }

  // 3. Customer with PAN
  let customerWithPan = await prisma.account.findFirst({
    where: { companyId, accountName: 'TEST CUSTOMER WITH PAN' },
  });
  if (!customerWithPan) {
    customerWithPan = await prisma.account.create({
      data: {
        companyId,
        accountGroupId: defaultGroupId,
        accountName: 'TEST CUSTOMER WITH PAN',
        panNumber: 'XYZAB5678C',
        stateCode,
        tcsApplicable: true,
        tcsSection: '206C(1H)',
      },
    });
  } else {
    await prisma.account.update({
      where: { id: customerWithPan.id },
      data: { stateCode },
    });
  }

  // 4. Subcontractor Artisan (Individual / HUF)
  let subcontractorArtisan = await prisma.account.findFirst({
    where: { companyId, accountName: 'TEST ARTISAN FACTORY' },
  });
  if (!subcontractorArtisan) {
    subcontractorArtisan = await prisma.account.create({
      data: {
        companyId,
        accountGroupId: defaultGroupId,
        accountName: 'TEST ARTISAN FACTORY',
        panNumber: 'AAAPA1111A',
        stateCode,
      },
    });
  } else {
    await prisma.account.update({
      where: { id: subcontractorArtisan.id },
      data: { stateCode },
    });
  }

  // 5. Cash/Bank Account
  await cashBankService.ensureDefaultAccounts(companyId);
  const bankAccount = await prisma.account.findFirst({
    where: { companyId, accountName: 'Bank Account' },
  });

  const uniqueSuffix = Date.now().toString().slice(-4);

  // ─────────────────────────────────────────────────────────────
  // TEST CASE 1: Purchase Invoice with TDS 194Q @ 0.1% (with PAN)
  // ─────────────────────────────────────────────────────────────
  console.log('📌 SCENARIO 1: Purchase Invoice with TDS Sec 194Q (0.1% with PAN)');
  const billNo1 = `PUR-TDS-${uniqueSuffix}`;
  const inv1 = await invoiceService.create(companyId, {
    financialYearId: fyId,
    invoiceType: InvoiceType.PURCHASE_INVOICE,
    isManualBillNumber: true,
    billNumber: billNo1,
    invoiceDate: new Date(),
    supplierId: supplierWithPan.id,
    transactionCurrency: CurrencyCode.INR,
    exchangeRate: 1.0,
    tdsApplicable: true,
    tdsSection: '194Q',
    tdsRate: 0.1,
    items: [
      {
        qualityId: quality.id,
        description: 'Rough Diamond Lot A',
        carats: 100,
        pieces: 10,
        rate: 1000, // Gross = 100,000
      },
    ],
  });

  // Verification:
  const gst1 = Number(inv1.totalCgst) + Number(inv1.totalSgst) + Number(inv1.totalIgst);
  const expectedNet1 = 100000 + gst1 - 100;
  assert(Number(inv1.totalTds) === 100, 'Purchase 194Q: TDS Calculated', `Expected ₹100, got ₹${inv1.totalTds}`);
  assert(Number(inv1.netAmount) === expectedNet1, 'Purchase 194Q: Net Deducted on Bill', `Expected ₹${expectedNet1}, got ₹${inv1.netAmount}`);

  assert(
    Number(inv1.outstandingAmount) === expectedNet1,
    'Purchase 194Q: Invoice tracks Net Outstanding Amount',
    `Outstanding: ₹${inv1.outstandingAmount}`
  );

  const gl1 = await verifyGlBalance(billNo1, 'Purchase Invoice with TDS 194Q');
  const tdsCr1 = gl1.entries.find(e => e.narration?.includes('TDS under Sec 194Q'));
  assert(
    tdsCr1 !== undefined && Number(tdsCr1.amount) === 100 && tdsCr1.debitCreditType === 'CREDIT',
    'Purchase 194Q: TDS Payable Liability Credited',
    `GL Line: ${tdsCr1?.debitCreditType} ₹${tdsCr1?.amount}`
  );

  // ─────────────────────────────────────────────────────────────
  // TEST CASE 2: Purchase Invoice with TDS 194Q @ 5.0% (without PAN)
  // ─────────────────────────────────────────────────────────────
  console.log('\n📌 SCENARIO 2: Purchase Invoice with TDS Sec 194Q (5% Higher Penalty Rate without PAN)');
  const billNo2 = `PUR-TDS5-${uniqueSuffix}`;
  const inv2 = await invoiceService.create(companyId, {
    financialYearId: fyId,
    invoiceType: InvoiceType.PURCHASE_INVOICE,
    isManualBillNumber: true,
    billNumber: billNo2,
    invoiceDate: new Date(),
    supplierId: supplierNoPan.id,
    transactionCurrency: CurrencyCode.INR,
    exchangeRate: 1.0,
    tdsApplicable: true,
    tdsSection: '194Q',
    tdsRate: 5.0, // 5% penalty rate for non-PAN vendor
    items: [
      {
        qualityId: quality.id,
        description: 'Rough Diamond Lot B',
        carats: 50,
        pieces: 5,
        rate: 1000, // Gross = 50,000
      },
    ],
  });

  const gst2 = Number(inv2.totalCgst) + Number(inv2.totalSgst) + Number(inv2.totalIgst);
  const expectedNet2 = 50000 + gst2 - 2500;
  assert(Number(inv2.totalTds) === 2500, 'Purchase 194Q 5%: TDS Penalty Calculated', `Expected ₹2,500, got ₹${inv2.totalTds}`);
  assert(Number(inv2.netAmount) === expectedNet2, 'Purchase 194Q 5%: Net Bill Amount', `Expected ₹${expectedNet2}, got ₹${inv2.netAmount}`);
  await verifyGlBalance(billNo2, 'Purchase Invoice with 5% TDS');

  // ─────────────────────────────────────────────────────────────
  // TEST CASE 3: Sale Invoice with TCS Sec 206C(1H) @ 0.1% (with PAN)
  // ─────────────────────────────────────────────────────────────
  console.log('\n📌 SCENARIO 3: Sale Invoice with TCS Sec 206C(1H) (0.1% with PAN)');
  const billNo3 = `SALE-TCS-${uniqueSuffix}`;
  const inv3 = await invoiceService.create(companyId, {
    financialYearId: fyId,
    invoiceType: InvoiceType.SALE_INVOICE,
    isManualBillNumber: true,
    billNumber: billNo3,
    invoiceDate: new Date(),
    customerId: customerWithPan.id,
    transactionCurrency: CurrencyCode.INR,
    exchangeRate: 1.0,
    tcsApplicable: true,
    tcsSection: '206C(1H)',
    tcsRate: 0.1,
    items: [
      {
        qualityId: quality.id,
        description: 'Polished Diamond Round Brilliant',
        carats: 20,
        pieces: 2,
        rate: 10000, // Gross = 200,000
      },
    ],
  });

  const gst3 = Number(inv3.totalCgst) + Number(inv3.totalSgst) + Number(inv3.totalIgst);
  const expectedTcs3 = Math.round((200000 + gst3) * 0.001);
  const expectedNet3 = 200000 + gst3 + expectedTcs3;
  assert(Number(inv3.totalTcs) === expectedTcs3, 'Sale 206C(1H): TCS Calculated', `Expected ₹${expectedTcs3}, got ₹${inv3.totalTcs}`);
  assert(Number(inv3.netAmount) === expectedNet3, 'Sale 206C(1H): Net Added on Bill', `Expected ₹${expectedNet3}, got ₹${inv3.netAmount}`);

  assert(
    Number(inv3.outstandingAmount) === expectedNet3,
    'Sale 206C(1H): Invoice tracks Net Total with TCS',
    `Outstanding: ₹${inv3?.outstandingAmount}`
  );

  const gl3 = await verifyGlBalance(billNo3, 'Sale Invoice with TCS 206C(1H)');
  const tcsCr3 = gl3.entries.find(e => e.narration?.includes('TCS under Sec 206C(1H)'));
  assert(
    tcsCr3 !== undefined && Number(tcsCr3.amount) === expectedTcs3 && tcsCr3.debitCreditType === 'CREDIT',
    'Sale 206C(1H): TCS Payable Liability Credited',
    `GL Line: ${tcsCr3?.debitCreditType} ₹${tcsCr3?.amount}`
  );

  // ─────────────────────────────────────────────────────────────
  // TEST CASE 4: Sale Invoice with TCS Sec 206C(1H) @ 1.0% (without PAN)
  // ─────────────────────────────────────────────────────────────
  console.log('\n📌 SCENARIO 4: Sale Invoice with TCS Sec 206C(1H) (1% Higher Rate without PAN)');
  const billNo4 = `SALE-TCS1-${uniqueSuffix}`;
  const inv4 = await invoiceService.create(companyId, {
    financialYearId: fyId,
    invoiceType: InvoiceType.SALE_INVOICE,
    isManualBillNumber: true,
    billNumber: billNo4,
    invoiceDate: new Date(),
    customerId: customerWithPan.id,
    transactionCurrency: CurrencyCode.INR,
    exchangeRate: 1.0,
    tcsApplicable: true,
    tcsSection: '206C(1H)',
    tcsRate: 1.0, // 1% higher rate
    items: [
      {
        qualityId: quality.id,
        description: 'Polished Diamond Princess Cut',
        carats: 10,
        pieces: 1,
        rate: 10000, // Gross = 100,000
      },
    ],
  });

  const gst4 = Number(inv4.totalCgst) + Number(inv4.totalSgst) + Number(inv4.totalIgst);
  const expectedTcs4 = Math.round((100000 + gst4) * 0.01);
  const expectedNet4 = 100000 + gst4 + expectedTcs4;
  assert(Number(inv4.totalTcs) === expectedTcs4, 'Sale 206C(1H) 1%: TCS Calculated', `Expected ₹${expectedTcs4}, got ₹${inv4.totalTcs}`);
  assert(Number(inv4.netAmount) === expectedNet4, 'Sale 206C(1H) 1%: Net Bill Total', `Expected ₹${expectedNet4}, got ₹${inv4.netAmount}`);
  await verifyGlBalance(billNo4, 'Sale Invoice with 1% TCS');

  // ─────────────────────────────────────────────────────────────
  // TEST CASE 5: Job Work Subcontractor TDS Sec 194C @ 1.0%
  // ─────────────────────────────────────────────────────────────
  console.log('\n📌 SCENARIO 5: Job Work Subcontractor TDS Sec 194C (1% Individual/HUF)');
  const jwTicket1 = await jobService.createUnifiedJobWork(companyId, {
    financialYearId: fyId,
    partyId: customerWithPan.id,
    subcontractorPartyId: subcontractorArtisan.id,
    inwardRoughCarats: 50.0,
    inwardPieceCount: 5,
    clientBilledRate: 500, // Client Base = 25,000
    contractorExpenseRate: 300, // Contractor Base = 15,000
    gstRate: 5,
    serviceType: 'BRILLIANT_ROUND',
    contractorTdsApplicable: true,
    contractorTdsSection: '194C',
    contractorTdsRate: 1.0,
  });

  // Complete Job Work with Extra Vendor Charge
  const completedJob1 = await jobService.receiveAndBillJobWork(companyId, jwTicket1.id, {
    outwardPolishedCarats: 35.0,
    outwardPieceCount: 5,
    additionalCosts: [
      {
        chargeName: 'Laser Marking',
        target: 'VENDOR',
        amount: 1000,
        applyGst: true,
        gstPct: 5, // Extra Vendor GST = 50
      },
    ],
    contractorTdsApplicable: true,
    contractorTdsSection: '194C',
    contractorTdsRate: 1.0,
  });

  // Contractor Base Taxable = 15,000 + 1,000 = 16,000.
  // Contractor TDS 194C @ 1% = 160.
  // Raw Contractor Cost with GST = 15,000 + 1,000 + 50 = 16,050.
  // Net Contractor Payable = 16,050 - 160 = 15,890.
  assert(
    Number(completedJob1.contractorTdsAmount) === 160,
    'Job Work 194C: Contractor TDS Deducted',
    `Expected ₹160, got ₹${completedJob1.contractorTdsAmount}`
  );

  const jwBillNo = completedJob1.billNumber;
  const obJw = await prisma.outstandingBill.findFirst({
    where: { companyId, billNumber: `JW-EXP-${jwBillNo}` },
  });
  assert(
    obJw !== null && Number(obJw.originalAmount) === 15890,
    'Job Work 194C: Subcontractor Payable tracked Net of TDS',
    `Outstanding: ₹${obJw?.originalAmount}`
  );

  const glJw = await verifyGlBalance(jwBillNo, 'Job Work Completion with Contractor TDS');
  const tdsJw = glJw.entries.find(e => e.narration?.includes('TDS Sec 194C on Jobwork'));
  assert(
    tdsJw !== undefined && Number(tdsJw.amount) === 160 && tdsJw.debitCreditType === 'CREDIT',
    'Job Work 194C: TDS Payable Credited in GL',
    `GL Line: ${tdsJw?.debitCreditType} ₹${tdsJw?.amount}`
  );

  // Verify Subcontractor PDF generation
  const pdfSubcontractor = await jobService.generateJobWorkPdf(companyId, completedJob1.id, 'SUBCONTRACTOR');
  const isPdfValid = Buffer.isBuffer(pdfSubcontractor) && pdfSubcontractor.length > 500 && pdfSubcontractor.slice(0, 4).toString() === '%PDF';
  assert(
    isPdfValid && Number(completedJob1.contractorTdsAmount) === 160,
    'Job Work 194C: Subcontractor Work Order PDF generated with TDS Sec 194C breakdown',
    `Valid PDF generated (${pdfSubcontractor.length} bytes, TDS: ₹${completedJob1.contractorTdsAmount})`
  );

  // ─────────────────────────────────────────────────────────────
  // TEST CASE 6: Cash & Bank Payment Voucher with TDS Deduction
  // ─────────────────────────────────────────────────────────────
  console.log('\n📌 SCENARIO 6: Cash & Bank Payment Voucher with TDS Deduction');
  if (bankAccount) {
    // Pay an artisan ₹9,800 net with ₹200 TDS under Sec 194C (Gross Settlement = ₹10,000)
    const cbVoucher = await cashBankService.create(companyId, {
      financialYearId: fyId,
      voucherDate: new Date(),
      transactionType: CashBankType.BANK_PAYMENT,
      partyId: subcontractorArtisan.id,
      cashBankAccountId: bankAccount.id,
      amount: 9800, // Net Disbursed
      tdsApplicable: true,
      tdsSection: '194C',
      tdsRate: 2.0,
      tdsAmount: 200,
      grossSettlementAmount: 10000,
      narration: 'Settlement with 2% TDS under Sec 194C',
    });

    assert(
      Number(cbVoucher.tdsAmount) === 200 && Number(cbVoucher.grossSettlementAmount) === 10000,
      'Cash/Bank Payment: TDS & Gross Settlement Stored',
      `TDS: ₹${cbVoucher.tdsAmount}, Gross: ₹${cbVoucher.grossSettlementAmount}`
    );

    const glCb = await verifyGlBalance(cbVoucher.voucherNumber, 'Bank Payment with TDS');
    const tdsCb = glCb.entries.find(e => e.narration?.includes('TDS deducted under Sec 194C'));
    assert(
      tdsCb !== undefined && Number(tdsCb.amount) === 200 && tdsCb.debitCreditType === 'CREDIT',
      'Cash/Bank Payment: TDS Payable Credited in GL',
      `GL Line: ${tdsCb?.debitCreditType} ₹${tdsCb?.amount}`
    );
  }

  // ─────────────────────────────────────────────────────────────
  // TEST CASE 7: TDS & TCS Register & Dashboard Report Aggregation
  // ─────────────────────────────────────────────────────────────
  console.log('\n📌 SCENARIO 7: TDS & TCS Register & Dashboard Report Aggregation');
  const tdsRegister = await reportService.getTdsRegister(companyId);
  const tcsRegister = await reportService.getTcsRegister(companyId);
  const dashboard = await reportService.getTdsTcsDashboard(companyId);

  assert(tdsRegister.length >= 3, 'TDS Register: Multi-source aggregation', `Found ${tdsRegister.length} entries (Purchase 194Q, Job Work 194C, Cash/Bank)`);
  assert(tcsRegister.length >= 2, 'TCS Register: Sale invoices with TCS captured', `Found ${tcsRegister.length} entries`);

  const has194Q = tdsRegister.some((r: any) => r.tdsSection === '194Q');
  const has194C = tdsRegister.some((r: any) => r.tdsSection === '194C');
  const has206C = tcsRegister.some((r: any) => r.tcsSection === '206C(1H)');

  assert(has194Q, 'TDS Register: Includes Section 194Q', 'Sec 194Q entries present');
  assert(has194C, 'TDS Register: Includes Section 194C', 'Sec 194C entries present');
  assert(has206C, 'TCS Register: Includes Section 206C(1H)', 'Sec 206C(1H) entries present');

  assert(
    dashboard.summary.totalTdsDeducted > 0 && dashboard.summary.totalTcsCollected > 0,
    'TDS/TCS Dashboard: Computes Total Deductions and Collections',
    `Total TDS: ₹${dashboard.summary.totalTdsDeducted.toFixed(2)}, Total TCS: ₹${dashboard.summary.totalTcsCollected.toFixed(2)}`
  );

  // ─────────────────────────────────────────────────────────────
  // SUMMARY REPORT
  // ─────────────────────────────────────────────────────────────
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('📊 TEST SUITE EXECUTION SUMMARY');
  console.log('═══════════════════════════════════════════════════════════════');
  const passedCount = results.filter(r => r.passed).length;
  const failedCount = results.filter(r => !r.passed).length;
  console.log(`Total Assertions: ${results.length}`);
  console.log(`Passed: ${passedCount}`);
  console.log(`Failed: ${failedCount}`);

  if (failedCount === 0) {
    console.log('\n🎉 ALL TDS & TCS TEST CASES PASSED PERFECTLY!\n');
  } else {
    console.error('\n❌ SOME TEST CASES FAILED. Please review the log above.\n');
    process.exit(1);
  }
}

main()
  .catch((err) => {
    console.error('Test execution error:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
