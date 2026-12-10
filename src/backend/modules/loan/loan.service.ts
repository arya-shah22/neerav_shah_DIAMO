// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Loan Management Service
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { CashBankService } from '../cashbank/cashbank.service';
import {
  Prisma,
  LoanType,
  InterestType,
  CompoundingFrequency,
  LoanStatus,
  VoucherType,
  DebitCreditType,
  CashBankType
} from '@prisma/client';
import { formatVoucherNumber, nextVoucherSequenceNumber } from '../../utils/voucher-number-formatter';
import { assertDateOpenForPosting, assertExistingVoucherOpen, findFinancialYearForDate, toDateKey } from '../../utils/fy-guard';
import { getOrCreateDefaultAccount, INTEREST_INCOME_LEDGER, INTEREST_EXPENSE_LEDGER } from '../../utils/default-account-helper';

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const PDFDocument = require('pdfkit');

@Injectable()
export class LoanService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  @Inject(CashBankService)
  private readonly cashBankService!: CashBankService;

  /**
   * Calculate interest details for preview/saving
   */
  calculateInterest(
    principal: number,
    rate: number,
    type: InterestType,
    frequency: CompoundingFrequency | null,
    durationMonths: number
  ) {
    const t = durationMonths / 12; // Time in years
    let totalInterest = 0;

    if (type === InterestType.SIMPLE) {
      totalInterest = (principal * rate * t) / 100;
    } else {
      // Compound Interest
      // Frequency: Monthly (12), Quarterly (4), Yearly (1)
      let n = 1;
      if (frequency === CompoundingFrequency.MONTHLY) n = 12;
      else if (frequency === CompoundingFrequency.QUARTERLY) n = 4;

      const r = rate / 100;
      const amount = principal * Math.pow(1 + r / n, n * t);
      totalInterest = amount - principal;
    }

    // Rounding off to 2 decimal places
    totalInterest = Math.round(totalInterest * 100) / 100;
    const totalRepayable = principal + totalInterest;

    return {
      totalInterest,
      totalRepayable
    };
  }

  /**
   * Helper to retrieve cash account balance
   */
  async getOnHandMoney(companyId: number): Promise<number> {
    const cashAccs = await this.prisma.account.findMany({
      where: {
        companyId,
        isDeleted: false,
        OR: [
          { accountName: { contains: 'cash' } },
          { accountGroup: { groupName: { contains: 'cash' } } }
        ]
      }
    });
    let sum = 0;
    for (const acc of cashAccs) {
      sum += await this.cashBankService.getRunningBalance(companyId, acc.id);
    }
    return sum;
  }

  /**
   * Helper to generate voucher numbers for Loan
   */
  private async generateVoucherNumber(companyId: number, financialYearId: number, date: Date = new Date()): Promise<string> {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });

    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const config = await this.prisma.voucherNumberConfig.upsert({
      where: {
        companyId_financialYearId_voucherType: {
          companyId,
          financialYearId,
          voucherType: VoucherType.LOAN_VOUCHER,
        },
      },
      update: {},
      create: {
        companyId,
        financialYearId,
        voucherType: VoucherType.LOAN_VOUCHER,
        method: 'AUTOMATIC',
        prefix: 'LN',
        separator: '-',
        digitLength: 6,
        includeYear: true,
        includeMonth: false,
        resetAnnually: true,
      },
    });

    if (!config) {
      throw new BadRequestException('Voucher configuration not found');
    }

    const nextNum = await nextVoucherSequenceNumber(this.prisma, companyId, financialYearId, VoucherType.LOAN_VOUCHER);

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    return formatVoucherNumber(nextNum, config, yearSuffix, 'LN', company.companyCode, date);
  }

  async previewVoucherNumber(companyId: number, financialYearId: number, loanDate?: Date | string): Promise<string> {
    // FY-01: preview the series of the FY that contains the loan date
    const byDate = await findFinancialYearForDate(this.prisma, companyId, loanDate);
    if (byDate) financialYearId = byDate.id;
    const dateKey = toDateKey(loanDate);
    const date = dateKey ? new Date(`${dateKey}T00:00:00.000Z`) : new Date();
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });

    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const config = await this.prisma.voucherNumberConfig.upsert({
      where: {
        companyId_financialYearId_voucherType: {
          companyId,
          financialYearId,
          voucherType: VoucherType.LOAN_VOUCHER,
        },
      },
      update: {},
      create: {
        companyId,
        financialYearId,
        voucherType: VoucherType.LOAN_VOUCHER,
        method: 'AUTOMATIC',
        prefix: 'LN',
        separator: '-',
        digitLength: 6,
        includeYear: true,
        includeMonth: false,
        resetAnnually: true,
      },
    });

    if (!config) {
      throw new BadRequestException('Voucher configuration not found');
    }

    const sequence = await this.prisma.voucherNumberSequence.findFirst({
      where: { companyId, financialYearId, voucherType: VoucherType.LOAN_VOUCHER },
    });

    const nextNum = (sequence?.currentNumber || 0) + 1;

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    return formatVoucherNumber(nextNum, config, yearSuffix, 'LN', company.companyCode, date);
  }

  /**
   * List all loans
   */
  async list(companyId: number) {
    return this.prisma.loan.findMany({
      where: { companyId, isDeleted: false },
      orderBy: [
        { loanDate: 'desc' },
        { id: 'desc' }
      ],
      include: {
        party: true,
        cashBankAccount: true,
        repayments: {
          include: { cashBankAccount: true }
        }
      }
    });
  }

  /**
   * Helper to check if account is a Bank account
   */
  private async isBankAccount(accountId: number): Promise<boolean> {
    const acc = await this.prisma.account.findUnique({
      where: { id: accountId },
      include: { accountGroup: true }
    });
    if (!acc) return false;
    const name = acc.accountName.toLowerCase();
    const groupName = acc.accountGroup?.groupName?.toLowerCase() || '';
    return name.includes('bank') || groupName.includes('bank');
  }

  /**
   * Create a loan entry and post to General Ledger
   */
  async create(companyId: number, data: Record<string, any>) {
    // FY-01 / FY-02: FY from the loan date; must be open and not locked
    const fy = await assertDateOpenForPosting(this.prisma, companyId, data.loanDate);
    const financialYearId = fy.id;
    const partyId = Number(data.partyId);
    const cashBankAccountId = Number(data.cashBankAccountId);
    const principalAmount = round2(Number(data.principalAmount) || 0);
    const interestRate = Number(data.interestRate) || 0;
    const interestType = data.interestType as InterestType;
    const compoundingFrequency = data.compoundingFrequency as CompoundingFrequency | null;
    const durationMonths = Number(data.durationMonths) || 0;
    const loanDate = new Date(`${toDateKey(data.loanDate)}T00:00:00.000Z`);
    const loanType = data.loanType as LoanType;
    const narration = data.narration || '';

    // CB-02: INR → rate 1; USD needs a real rate (no silent fallback)
    const transactionCurrency: 'INR' | 'USD' = data.transactionCurrency === 'USD' ? 'USD' : 'INR';
    const exchangeRate = transactionCurrency === 'USD' ? Number(data.exchangeRate) : 1;
    if (!(exchangeRate > 0)) {
      throw new BadRequestException('Enter the exchange rate (₹ per $) for a USD loan');
    }
    const principalAmountAlt = round2(principalAmount * exchangeRate);

    if (!partyId || !cashBankAccountId) {
      throw new BadRequestException('Party and Cash/Bank accounts must be selected');
    }
    if (partyId === cashBankAccountId) {
      throw new BadRequestException('Party and Cash/Bank ledger cannot be the same');
    }
    if (principalAmount <= 0) {
      throw new BadRequestException('Principal amount must be greater than zero');
    }
    const isBankLedger = await this.isBankAccount(cashBankAccountId);
    await this.cashBankService.assertCashBankLedger(companyId, cashBankAccountId, !isBankLedger);

    const { totalInterest, totalRepayable } = this.calculateInterest(
      principalAmount,
      interestRate,
      interestType,
      compoundingFrequency,
      durationMonths
    );

    const isManual = data.isManualBillNumber === true;
    const voucherNumber = isManual && data.billNumber
      ? String(data.billNumber)
      : await this.generateVoucherNumber(companyId, financialYearId, loanDate);

    // Calculate due date
    const dueDate = new Date(loanDate);
    dueDate.setMonth(dueDate.getMonth() + durationMonths);

    return this.prisma.$transaction(async (tx) => {
      const loan = await tx.loan.create({
        data: {
          companyId,
          financialYearId,
          voucherNumber,
          loanType,
          partyId,
          cashBankAccountId,
          principalAmount,
          interestRate,
          interestType,
          compoundingFrequency,
          durationMonths,
          loanDate,
          dueDate,
          status: LoanStatus.ACTIVE,
          narration,
          totalInterest,
          totalRepayable,
          amountRepaid: 0,
          // LOAN-02: on day 0 only the principal is owed; interest accrues with
          // time and is booked when it is settled (see repay()).
          balanceRemaining: principalAmount,
          transactionCurrency,
          exchangeRate,
          principalAmountAlt,
        }
      });

      // 3. Create entry in Cash/Bank Book
      const isGiven = loanType === LoanType.GIVEN;

      const isBank = isBankLedger;
      let cbType: CashBankType;
      if (isGiven) {
        cbType = isBank ? CashBankType.BANK_PAYMENT : CashBankType.CASH_PAYMENT;
      } else {
        cbType = isBank ? CashBankType.BANK_RECEIPT : CashBankType.CASH_RECEIPT;
      }

      // NUM-01: same numbering series as manual Cash & Bank vouchers
      const cbVoucherNo = await this.cashBankService.generateVoucherNumber(companyId, financialYearId, cbType, loanDate, tx);

      await tx.cashBankVoucher.create({
        data: {
          companyId,
          financialYearId,
          transactionType: cbType,
          voucherNumber: cbVoucherNo,
          voucherDate: loanDate,
          status: 'POSTED',
          partyId,
          cashBankAccountId,
          amount: principalAmount,
          narration: `Loan Inception: ${narration}`,
          referenceBillNo: voucherNumber,
          transactionCurrency,
          exchangeRate,
          amountAlt: principalAmountAlt,
        }
      });

      // 4. Post General Ledger Entries for Loan Inception
      const partyDc = isGiven ? DebitCreditType.DEBIT : DebitCreditType.CREDIT;
      const cashBankDc = isGiven ? DebitCreditType.CREDIT : DebitCreditType.DEBIT;

      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: partyId,
          voucherDate: loanDate,
          debitCreditType: partyDc,
          amount: principalAmountAlt,
          originalCurrency: transactionCurrency as any,
          originalAmount: principalAmount,
          exchangeRate,
          sourceVoucherType: VoucherType.LOAN_VOUCHER,
          sourceVoucherId: loan.id,
          sourceBillNumber: voucherNumber,
          narration: `Loan ${isGiven ? 'Given' : 'Taken'}: ${narration}`,
        },
      });

      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: cashBankAccountId,
          voucherDate: loanDate,
          debitCreditType: cashBankDc,
          amount: principalAmountAlt,
          originalCurrency: transactionCurrency as any,
          originalAmount: principalAmount,
          exchangeRate,
          sourceVoucherType: VoucherType.LOAN_VOUCHER,
          sourceVoucherId: loan.id,
          sourceBillNumber: voucherNumber,
          narration: `Loan ${isGiven ? 'Given' : 'Taken'}: ${narration}`,
        },
      });

      return loan;
    });
  }

  /**
   * Months elapsed between two dates, for pro-rata interest.
   * LOAN-02: 0 days → 0 months (no artificial 0.1-month minimum).
   */
  private elapsedMonths(from: Date, to: Date): number {
    const diffTime = Math.max(0, new Date(to).getTime() - new Date(from).getTime());
    const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));
    return (diffDays / 365) * 12;
  }

  /** LOAN-01: Interest Income (loan given) / Interest Expense (loan taken) ledger. */
  private async interestLedgerId(companyId: number, isGiven: boolean): Promise<number> {
    const def = isGiven ? INTEREST_INCOME_LEDGER : INTEREST_EXPENSE_LEDGER;
    return getOrCreateDefaultAccount(this.prisma, companyId, def.name, def.group);
  }

  /** INR interest already booked to the GL for this loan (net). */
  private async bookedInterestInr(
    tx: Prisma.TransactionClient,
    companyId: number,
    loanId: number,
    interestLedgerId: number,
    isGiven: boolean,
  ): Promise<number> {
    const rows = await tx.generalLedgerEntry.groupBy({
      by: ['debitCreditType'],
      where: { companyId, accountId: interestLedgerId, sourceVoucherType: VoucherType.LOAN_VOUCHER, sourceVoucherId: loanId },
      _sum: { amount: true },
    });
    const dr = Number(rows.find((r) => r.debitCreditType === DebitCreditType.DEBIT)?._sum.amount || 0);
    const cr = Number(rows.find((r) => r.debitCreditType === DebitCreditType.CREDIT)?._sum.amount || 0);
    return round2(isGiven ? cr - dr : dr - cr);
  }

  /**
   * LOAN-01: book the interest accrued up to `date` that is not yet in the GL.
   * Loan given:  Dr Party / Cr Interest Income.
   * Loan taken:  Dr Interest Expense / Cr Party.
   * Returns the INR interest booked by this call.
   */
  private async accrueInterest(
    tx: Prisma.TransactionClient,
    companyId: number,
    loan: { id: number; partyId: number; voucherNumber: string; loanType: LoanType; transactionCurrency: any },
    interestToDate: number,
    exRate: number,
    interestLedgerId: number | null,
    date: Date,
  ): Promise<number> {
    if (!interestLedgerId || interestToDate <= 0) return 0;
    const isGiven = loan.loanType === LoanType.GIVEN;
    const already = await this.bookedInterestInr(tx, companyId, loan.id, interestLedgerId, isGiven);
    const delta = round2(round2(interestToDate * exRate) - already);
    if (delta < 0.01) return 0;

    const common = {
      companyId,
      voucherDate: date,
      amount: delta,
      originalCurrency: 'INR' as const,
      originalAmount: delta,
      exchangeRate: 1,
      sourceVoucherType: VoucherType.LOAN_VOUCHER,
      sourceVoucherId: loan.id,
      sourceBillNumber: loan.voucherNumber,
      narration: `Loan interest ${isGiven ? 'receivable' : 'payable'} (${loan.voucherNumber})`,
    };
    await tx.generalLedgerEntry.create({
      data: { ...common, accountId: isGiven ? loan.partyId : interestLedgerId, debitCreditType: DebitCreditType.DEBIT },
    });
    await tx.generalLedgerEntry.create({
      data: { ...common, accountId: isGiven ? interestLedgerId : loan.partyId, debitCreditType: DebitCreditType.CREDIT },
    });
    return delta;
  }

  /**
   * Record repayment against a loan (With Dynamic Pro-Rata Interest)
   */
  async repay(companyId: number, data: Record<string, any>) {
    const loanId = Number(data.loanId);
    const amount = round2(Number(data.amount) || 0);
    const cashBankAccountId = Number(data.cashBankAccountId);
    const narration = data.narration || '';

    if (!loanId || !cashBankAccountId || amount <= 0) {
      throw new BadRequestException('Valid Loan, Cash/Bank Account and positive amount are required');
    }

    // LOAN-03: no future-dated repayments
    const payKey = toDateKey(data.paymentDate);
    if (!payKey) throw new BadRequestException('Repayment date is required');
    const todayKey = toDateKey(new Date(Date.now() - new Date().getTimezoneOffset() * 60000));
    if (todayKey && payKey > todayKey) {
      throw new BadRequestException('Repayment date cannot be in the future');
    }
    // FY-01 / FY-02: the repayment belongs to the FY of its own date
    const payFy = await assertDateOpenForPosting(this.prisma, companyId, payKey);
    const paymentDate = new Date(`${payKey}T00:00:00.000Z`);

    const existingLoan = await this.prisma.loan.findFirst({ where: { id: loanId, companyId, isDeleted: false } });
    if (!existingLoan) throw new BadRequestException('Loan not found');
    if (payKey < (toDateKey(existingLoan.loanDate) || '')) {
      throw new BadRequestException('Repayment date cannot be before the loan date');
    }
    const isBank = await this.isBankAccount(cashBankAccountId);
    await this.cashBankService.assertCashBankLedger(companyId, cashBankAccountId, !isBank);
    const interestLedgerId = Number(existingLoan.interestRate) > 0
      ? await this.interestLedgerId(companyId, existingLoan.loanType === LoanType.GIVEN)
      : null;

    return this.prisma.$transaction(async (tx) => {
      const loan = await tx.loan.findFirst({
        where: { id: loanId, companyId, isDeleted: false }
      });
      if (!loan) throw new BadRequestException('Loan not found');

      // Pro-rata interest up to the payment date
      const { totalInterest: newInterest, totalRepayable: newRepayable } = this.calculateInterest(
        Number(loan.principalAmount),
        Number(loan.interestRate),
        loan.interestType,
        loan.compoundingFrequency,
        this.elapsedMonths(loan.loanDate, paymentDate)
      );

      const nextRepaid = round2(Number(loan.amountRepaid) + amount);
      const nextBalance = Math.max(0, round2(newRepayable - nextRepaid));

      let nextStatus: LoanStatus = LoanStatus.PARTIAL;
      if (nextBalance <= 0.01) {
        nextStatus = LoanStatus.CLOSED;
      }

      // If Taken loan: we repay outward cash (Cash credited, Party debited)
      // If Given loan: they repay inward cash (Cash debited, Party credited)
      const isGiven = loan.loanType === LoanType.GIVEN;

      const exRate = Number(loan.exchangeRate) || 1.0;
      const amountAlt = round2(amount * exRate);

      const repayment = await tx.loanRepayment.create({
        data: {
          loanId,
          paymentDate,
          amount,
          exchangeRate: exRate,
          amountAlt,
          cashBankAccountId,
          narration
        }
      });

      await tx.loan.update({
        where: { id: loanId },
        data: {
          totalInterest: newInterest,
          totalRepayable: newRepayable,
          amountRepaid: nextRepaid,
          balanceRemaining: nextBalance,
          status: nextStatus
        }
      });

      // LOAN-01: book interest accrued up to this repayment
      await this.accrueInterest(tx, companyId, loan, newInterest, exRate, interestLedgerId, paymentDate);

      // 3. Create entry in Cash/Bank Book
      let cbType: CashBankType;
      if (isGiven) {
        cbType = isBank ? CashBankType.BANK_RECEIPT : CashBankType.CASH_RECEIPT;
      } else {
        cbType = isBank ? CashBankType.BANK_PAYMENT : CashBankType.CASH_PAYMENT;
      }

      // NUM-01: same numbering series as manual Cash & Bank vouchers
      const cbVoucherNo = await this.cashBankService.generateVoucherNumber(companyId, payFy.id, cbType, paymentDate, tx);

      await tx.cashBankVoucher.create({
        data: {
          companyId,
          financialYearId: payFy.id,
          transactionType: cbType,
          voucherNumber: cbVoucherNo,
          voucherDate: paymentDate,
          status: 'POSTED',
          partyId: loan.partyId,
          cashBankAccountId,
          amount,
          narration: `Loan Repayment: ${narration}`,
          referenceBillNo: loan.voucherNumber,
          transactionCurrency: loan.transactionCurrency,
          exchangeRate: exRate,
          amountAlt,
        }
      });

      // Post General Ledger Entries for Loan Repayment
      const repayCashBankDc = isGiven ? DebitCreditType.DEBIT : DebitCreditType.CREDIT;
      const repayPartyDc = isGiven ? DebitCreditType.CREDIT : DebitCreditType.DEBIT;

      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: cashBankAccountId,
          voucherDate: paymentDate,
          debitCreditType: repayCashBankDc,
          amount: amountAlt,
          originalCurrency: loan.transactionCurrency,
          originalAmount: amount,
          exchangeRate: exRate,
          sourceVoucherType: VoucherType.LOAN_VOUCHER,
          sourceVoucherId: loan.id,
          sourceBillNumber: loan.voucherNumber,
          narration: `Loan Repayment (${loan.voucherNumber}): ${narration}`,
        },
      });

      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: loan.partyId,
          voucherDate: paymentDate,
          debitCreditType: repayPartyDc,
          amount: amountAlt,
          originalCurrency: loan.transactionCurrency,
          originalAmount: amount,
          exchangeRate: exRate,
          sourceVoucherType: VoucherType.LOAN_VOUCHER,
          sourceVoucherId: loan.id,
          sourceBillNumber: loan.voucherNumber,
          narration: `Loan Repayment (${loan.voucherNumber}): ${narration}`,
        },
      });

      return repayment;
    });
  }

  /**
   * Record bad debt write-off / default settlement against a loan
   */
  async writeOff(companyId: number, data: Record<string, any>) {
    const loanId = Number(data.loanId);
    const amount = round2(Number(data.amount) || 0);
    const writeOffAccountId = Number(data.writeOffAccountId);
    const narration = data.narration || '';

    if (!loanId || !writeOffAccountId || amount <= 0) {
      throw new BadRequestException('Valid Loan, Write-Off Account and positive amount are required');
    }

    const woKey = toDateKey(data.writeOffDate);
    await assertDateOpenForPosting(this.prisma, companyId, woKey);
    const writeOffDate = new Date(`${woKey}T00:00:00.000Z`);

    const existingLoan = await this.prisma.loan.findFirst({ where: { id: loanId, companyId, isDeleted: false } });
    if (!existingLoan) throw new BadRequestException('Loan not found');
    const interestLedgerId = Number(existingLoan.interestRate) > 0
      ? await this.interestLedgerId(companyId, existingLoan.loanType === LoanType.GIVEN)
      : null;

    return this.prisma.$transaction(async (tx) => {
      const loan = await tx.loan.findFirst({
        where: { id: loanId, companyId, isDeleted: false }
      });
      if (!loan) throw new BadRequestException('Loan not found');

      // Recalculate interest up to writeOffDate
      const { totalInterest: newInterest, totalRepayable: newRepayable } = this.calculateInterest(
        Number(loan.principalAmount),
        Number(loan.interestRate),
        loan.interestType,
        loan.compoundingFrequency,
        this.elapsedMonths(loan.loanDate, writeOffDate)
      );

      const nextRepaid = round2(Number(loan.amountRepaid) + amount);
      const nextBalance = Math.max(0, round2(newRepayable - nextRepaid));

      let nextStatus: LoanStatus = LoanStatus.PARTIAL;
      if (nextBalance <= 0.01) {
        nextStatus = LoanStatus.CLOSED;
      }

      const isGiven = loan.loanType === LoanType.GIVEN;
      const exRate = Number(loan.exchangeRate) || 1.0;

      // LOAN-01: interest up to the write-off date is booked first, so the party
      // ledger holds principal + interest − repayments; the write-off clears up to that.
      await this.accrueInterest(tx, companyId, loan, newInterest, exRate, interestLedgerId, writeOffDate);
      const booked = interestLedgerId ? await this.bookedInterestInr(tx, companyId, loan.id, interestLedgerId, isGiven) : 0;
      const partyOutstandingInr = Math.max(0, round2(Number(loan.principalAmountAlt || 0) + booked - Number(loan.amountRepaid) * exRate));
      const glWriteOffAmount = Math.min(round2(amount * exRate), partyOutstandingInr);

      // Create repayment record using writeOffAccountId for the cashBankAccountId field
      const repayment = await tx.loanRepayment.create({
        data: {
          loanId,
          paymentDate: writeOffDate,
          amount,
          exchangeRate: exRate,
          amountAlt: round2(amount * exRate),
          cashBankAccountId: writeOffAccountId,
          narration: `[WRITE-OFF] ${narration}`
        }
      });

      await tx.loan.update({
        where: { id: loanId },
        data: {
          totalInterest: newInterest,
          totalRepayable: newRepayable,
          amountRepaid: nextRepaid,
          balanceRemaining: nextBalance,
          status: nextStatus
        }
      });

      if (glWriteOffAmount > 0) {
        // Post General Ledger Entries for Write-Off
        // 1. Post to Write-Off Account
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: writeOffAccountId,
            voucherDate: writeOffDate,
            debitCreditType: isGiven ? DebitCreditType.DEBIT : DebitCreditType.CREDIT,
            amount: glWriteOffAmount,
            sourceVoucherType: VoucherType.LOAN_VOUCHER,
            sourceVoucherId: loanId,
            sourceBillNumber: loan.voucherNumber,
            narration: `Write-Off against Loan ${loan.voucherNumber}: ${narration}`,
          }
        });

        // 2. Post to Party Account
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: loan.partyId,
            voucherDate: writeOffDate,
            debitCreditType: isGiven ? DebitCreditType.CREDIT : DebitCreditType.DEBIT,
            amount: glWriteOffAmount,
            sourceVoucherType: VoucherType.LOAN_VOUCHER,
            sourceVoucherId: loanId,
            sourceBillNumber: loan.voucherNumber,
            narration: `Write-Off against Loan ${loan.voucherNumber}: ${narration}`,
          }
        });
      }

      return repayment;
    });
  }

  /**
   * Delete loan and reverse GL/CashBank entries
   */
  async delete(id: number, companyId: number) {
    // FY-02: the loan and every repayment must be in an open, unlocked period
    await assertExistingVoucherOpen(this.prisma, companyId, 'loan', id);
    const loan = await this.prisma.loan.findFirst({
      where: { id, companyId, isDeleted: false },
      include: { repayments: { select: { paymentDate: true } } },
    });
    if (!loan) throw new BadRequestException('Loan not found');
    for (const r of loan.repayments) {
      await assertDateOpenForPosting(this.prisma, companyId, r.paymentDate);
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Delete all repayments associated with the loan
      await tx.loanRepayment.deleteMany({
        where: { loanId: id }
      });

      // 2. Delete all general ledger entries referencing this loan
      await tx.generalLedgerEntry.deleteMany({
        where: {
          companyId,
          sourceVoucherType: VoucherType.LOAN_VOUCHER,
          sourceVoucherId: id
        }
      });

      // 3. Delete any CashBankVoucher entries referencing this loan's voucher number
      await tx.cashBankVoucher.deleteMany({
        where: {
          companyId,
          referenceBillNo: loan.voucherNumber
        }
      });

      // 4. Hard delete/soft delete the loan header
      await tx.loan.update({
        where: { id },
        data: {
          isDeleted: true,
          deletedAt: new Date()
        }
      });

      return { success: true };
    });
  }

  /**
   * PDF Statement builder using pdfkit (Professional Edition)
   */
  async generateStatementPdf(companyId: number): Promise<Buffer> {
    const loans = await this.prisma.loan.findMany({
      where: { companyId, isDeleted: false },
      include: { party: true }
    });

    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const companyName = company ? company.companyName : 'DIAMO ERP';
    const city = company ? company.city : 'Surat';
    const stateCode = company ? company.stateCode : '01';

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ 
        margin: 40,
        size: 'A4',
        info: {
          Title: 'Loan Accounts Statement',
          Author: 'DIAMO ERP',
        }
      });
      const chunks: Buffer[] = [];

      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', (err: Error) => reject(err));

      const primaryColor = '#0F172A'; // Slate 900
      const secondaryColor = '#475569'; // Slate 600
      const accentBlue = '#2563EB'; // Blue 600
      const accentOrange = '#EA580C'; // Orange 600
      const lightBorder = '#E2E8F0'; // Slate 200
      const lightBg = '#F8FAFC'; // Slate 50

      // ─── Header Section ─────────────────────────────────────
      // Left side: Company Name
      doc.fillColor(primaryColor).fontSize(16).font('Helvetica-Bold').text(companyName.toUpperCase(), 40, 40);
      doc.fillColor(secondaryColor).fontSize(8).font('Helvetica').text(`GSTIN State Code: ${stateCode} | Address: ${city}, India`, 40, 58);

      // Right side: Document Title
      doc.fillColor(primaryColor).fontSize(12).font('Helvetica-Bold').text('LOAN BOOK STATEMENT', 380, 40, { align: 'right', width: 175 });
      const currentDate = new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
      doc.fillColor(secondaryColor).fontSize(8).font('Helvetica').text(`Generated: ${currentDate}`, 380, 55, { align: 'right', width: 175 });

      // Separator Line
      doc.strokeColor(lightBorder).lineWidth(1).moveTo(40, 72).lineTo(555, 72).stroke();

      // Compute statistics
      let totalGiven = 0;
      let totalGivenRepaid = 0;
      let totalGivenRemaining = 0;

      let totalTaken = 0;
      let totalTakenRepaid = 0;
      let totalTakenRemaining = 0;

      loans.forEach((l) => {
        const principal = Number(l.principalAmount);
        const repaid = Number(l.amountRepaid);
        const remaining = Number(l.balanceRemaining);

        if (l.loanType === LoanType.GIVEN) {
          totalGiven += principal;
          totalGivenRepaid += repaid;
          totalGivenRemaining += remaining;
        } else {
          totalTaken += principal;
          totalTakenRepaid += repaid;
          totalTakenRemaining += remaining;
        }
      });

      // ─── Summary Card Panels ─────────────────────────────────
      let cardY = 85;
      
      // Card 1: Loans Given (Receivables)
      doc.roundedRect(40, cardY, 245, 65, 6).fillAndStroke(lightBg, lightBorder);
      doc.fillColor(accentBlue).fontSize(9).font('Helvetica-Bold').text('LOANS GIVEN (RECEIVABLES)', 50, cardY + 10);
      doc.fillColor(secondaryColor).fontSize(8).font('Helvetica').text('Principal Principal:', 50, cardY + 24);
      doc.fillColor(primaryColor).fontSize(9).font('Helvetica-Bold').text(`₹ ${totalGiven.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`, 160, cardY + 24, { align: 'right', width: 115 });
      doc.fillColor(secondaryColor).fontSize(8).font('Helvetica').text('Outstanding Balance:', 50, cardY + 36);
      doc.fillColor(accentBlue).fontSize(10).font('Helvetica-Bold').text(`₹ ${totalGivenRemaining.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`, 160, cardY + 36, { align: 'right', width: 115 });

      // Card 2: Loans Taken (Payables)
      doc.roundedRect(310, cardY, 245, 65, 6).fillAndStroke(lightBg, lightBorder);
      doc.fillColor(accentOrange).fontSize(9).font('Helvetica-Bold').text('LOANS TAKEN (PAYABLES)', 320, cardY + 10);
      doc.fillColor(secondaryColor).fontSize(8).font('Helvetica').text('Principal Principal:', 320, cardY + 24);
      doc.fillColor(primaryColor).fontSize(9).font('Helvetica-Bold').text(`₹ ${totalTaken.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`, 430, cardY + 24, { align: 'right', width: 115 });
      doc.fillColor(secondaryColor).fontSize(8).font('Helvetica').text('Outstanding Balance:', 320, cardY + 36);
      doc.fillColor(accentOrange).fontSize(10).font('Helvetica-Bold').text(`₹ ${totalTakenRemaining.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`, 430, cardY + 36, { align: 'right', width: 115 });

      let currentY = 170;

      // Table draw utility helper
      const drawTable = (title: string, data: any[], colorTheme: string) => {
        if (data.length === 0) return;

        // Header Title
        doc.fillColor(primaryColor).fontSize(10).font('Helvetica-Bold').text(title.toUpperCase(), 40, currentY);
        currentY += 15;

        // Draw header row background bar
        doc.rect(40, currentY, 515, 20).fill(colorTheme);

        // Header column labels
        doc.fillColor('#FFFFFF').fontSize(8).font('Helvetica-Bold');
        doc.text('VOUCHER NO', 45, currentY + 6, { width: 90 });
        doc.text('PARTY ACCOUNT', 140, currentY + 6, { width: 120 });
        doc.text('PRINCIPAL', 265, currentY + 6, { width: 70, align: 'right' });
        doc.text('RATE', 340, currentY + 6, { width: 45, align: 'right' });
        doc.text('INTEREST', 390, currentY + 6, { width: 65, align: 'right' });
        doc.text('OUTSTANDING', 460, currentY + 6, { width: 90, align: 'right' });

        currentY += 20;

        // Draw data rows
        data.forEach((row, i) => {
          // Page overflow check
          if (currentY > 750) {
            doc.addPage();
            currentY = 40;
            // Draw table header again on next page
            doc.rect(40, currentY, 515, 20).fill(colorTheme);
            doc.fillColor('#FFFFFF').fontSize(8).font('Helvetica-Bold');
            doc.text('VOUCHER NO', 45, currentY + 6, { width: 90 });
            doc.text('PARTY ACCOUNT', 140, currentY + 6, { width: 120 });
            doc.text('PRINCIPAL', 265, currentY + 6, { width: 70, align: 'right' });
            doc.text('RATE', 340, currentY + 6, { width: 45, align: 'right' });
            doc.text('INTEREST', 390, currentY + 6, { width: 65, align: 'right' });
            doc.text('OUTSTANDING', 460, currentY + 6, { width: 90, align: 'right' });
            currentY += 20;
          }

          // Row background tint for alternate lines
          if (i % 2 === 1) {
            doc.rect(40, currentY, 515, 18).fill('#F8FAFC');
          }

          doc.fillColor(primaryColor).fontSize(8).font('Helvetica');
          doc.text(row.voucherNumber, 45, currentY + 5, { width: 90 });
          doc.text(row.party?.accountName || '—', 140, currentY + 5, { width: 120 });
          doc.text(Number(row.principalAmount).toLocaleString('en-IN', { minimumFractionDigits: 2 }), 265, currentY + 5, { width: 70, align: 'right' });
          doc.text(`${row.interestRate}%`, 340, currentY + 5, { width: 45, align: 'right' });
          doc.text(Number(row.totalInterest).toLocaleString('en-IN', { minimumFractionDigits: 2 }), 390, currentY + 5, { width: 65, align: 'right' });
          
          const bal = Number(row.balanceRemaining);
          doc.fillColor(bal > 0 ? (row.loanType === 'GIVEN' ? accentBlue : accentOrange) : secondaryColor);
          doc.font('Helvetica-Bold').text(bal.toLocaleString('en-IN', { minimumFractionDigits: 2 }), 460, currentY + 5, { width: 90, align: 'right' });

          // Thin border separator
          doc.strokeColor('#F1F5F9').lineWidth(0.5).moveTo(40, currentY + 18).lineTo(555, currentY + 18).stroke();
          currentY += 18;
        });

        currentY += 25;
      };

      // 1. Render Given Loans Table
      const givenList = loans.filter(l => l.loanType === LoanType.GIVEN);
      drawTable('LOANS GIVEN (Receivables Ledger)', givenList, '#1E3A8A');

      // 2. Render Taken Loans Table
      const takenList = loans.filter(l => l.loanType === LoanType.TAKEN);
      drawTable('LOANS TAKEN (Payables Ledger)', takenList, '#C2410C');

      // Footer signature space
      if (currentY > 700) {
        doc.addPage();
        currentY = 40;
      }
      doc.strokeColor(lightBorder).lineWidth(1).moveTo(40, 780).lineTo(555, 780).stroke();
      doc.fillColor(secondaryColor).fontSize(7).font('Helvetica').text('DIAMO ERP — Automated Accounting Engine. All figures are in INR.', 40, 785);
      doc.text(`Page 1 of 1`, 480, 785, { align: 'right', width: 75 });

      doc.end();
    });
  }
}
