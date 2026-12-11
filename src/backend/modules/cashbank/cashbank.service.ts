// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Cash & Bank Voucher Service (Phase 9)
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { Prisma, CashBankType, VoucherStatus, DebitCreditType, VoucherType, PaymentStatus, InvoiceStatus, InvoiceType } from '@prisma/client';
import { formatVoucherNumber, nextVoucherSequenceNumber, getOrInitializeVoucherConfig } from '../../utils/voucher-number-formatter';
import { assertDateOpenForPosting, assertExistingVoucherOpen, toDateKey } from '../../utils/fy-guard';
import { getOrCreateDefaultAccount, FOREX_GAIN_LOSS_LEDGER } from '../../utils/default-account-helper';

/** Voucher type + default prefix for each cash/bank transaction type (CB-04 / SET-01). */
const CASH_BANK_TYPE_META: Record<CashBankType, { vType: VoucherType; code: string }> = {
  [CashBankType.CASH_PAYMENT]: { vType: VoucherType.CASH_PAYMENT, code: 'CP' },
  [CashBankType.CASH_RECEIPT]: { vType: VoucherType.CASH_RECEIPT, code: 'CR' },
  [CashBankType.BANK_PAYMENT]: { vType: VoucherType.BANK_PAYMENT, code: 'BP' },
  [CashBankType.BANK_RECEIPT]: { vType: VoucherType.BANK_RECEIPT, code: 'BR' },
};

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Bill types that can be settled by a receipt / payment (CB-05: sale debit notes too). */
const SALE_SETTLE_TYPES = [InvoiceType.SALE_INVOICE, InvoiceType.SALE_DEBIT_NOTE];
const PURCHASE_SETTLE_TYPES = [InvoiceType.PURCHASE_INVOICE];

/**
 * Notes that can be offset in a voucher (CB-03).
 * - Payment: purchase returns AND purchase credit notes (PDN) both REDUCE the
 *   payable, so both are credit offsets that reduce the cash paid out.
 * - Receipt: a sale return reduces the receivable (credit offset); a sale debit
 *   note increases it (debit addition, collected with the bill).
 */
function noteTypesFor(isPurchase: boolean, isCreditAdjustment: boolean): InvoiceType[] {
  if (isPurchase) return isCreditAdjustment ? [InvoiceType.PURCHASE_RETURN, InvoiceType.PURCHASE_DEBIT_NOTE] : [];
  return isCreditAdjustment ? [InvoiceType.SALE_RETURN] : [InvoiceType.SALE_DEBIT_NOTE];
}

@Injectable()
export class CashBankService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  /**
   * POST-01 / CB-01: make sure the chosen Cash/Bank ledger is a real cash or bank
   * ledger of this company (its group, or a parent group, is a Cash/Bank group).
   */
  async assertCashBankLedger(companyId: number, accountId: number, isCash: boolean) {
    const account = await this.prisma.account.findFirst({
      where: { id: accountId, companyId, isDeleted: false },
      include: { accountGroup: true },
    });
    if (!account) throw new BadRequestException('Selected Cash/Bank ledger was not found');

    const names: string[] = [account.accountName.toLowerCase()];
    let group: { groupName: string; parentGroupId: number | null } | null = account.accountGroup;
    for (let depth = 0; group && depth < 6; depth++) {
      names.push(group.groupName.toLowerCase());
      group = group.parentGroupId
        ? await this.prisma.accountGroup.findFirst({ where: { id: group.parentGroupId, companyId }, select: { groupName: true, parentGroupId: true } })
        : null;
    }
    const keyword = isCash ? 'cash' : 'bank';
    if (!names.some((n) => n.includes(keyword))) {
      throw new BadRequestException(`"${account.accountName}" is not a ${isCash ? 'Cash' : 'Bank'} ledger. Select a ledger under the ${isCash ? 'Cash' : 'Bank'} Accounts group.`);
    }
    return account;
  }


  /**
   * List recent Cash & Bank vouchers
   */
  async list(companyId: number) {
    // POST-01: generic "Cash Account" / "Bank Account" / "Voucher Adjustment
    // Clearing" ledgers are no longer auto-created; vouchers post to the
    // Cash/Bank ledger chosen on the form.
    return this.prisma.cashBankVoucher.findMany({
      where: { companyId, isDeleted: false },
      orderBy: [
        { voucherDate: 'desc' },
        { id: 'desc' }
      ],
      include: {
        party: true,
        cashBankAccount: true
      }
    });
  }

  /**
   * Helper to fetch outstanding JVs for a customer/supplier
   */
  async listUnpaidJVs(companyId: number, partyId: number, isReceipt: boolean) {
    const targetType = isReceipt ? DebitCreditType.DEBIT : DebitCreditType.CREDIT;

    // Find APPROVED/SAVED JV lines matching party and type
    const jvLines = await this.prisma.journalVoucherLine.findMany({
      where: {
        accountId: partyId,
        debitCreditType: targetType,
        journalVoucher: {
          companyId,
          isDeleted: false,
          status: { in: [VoucherStatus.POSTED] }
        }
      },
      include: {
        journalVoucher: true
      }
    });

    const list = [];
    for (const line of jvLines) {
      const jv = line.journalVoucher;

      // Calculate how much has been settled in active CashBankVouchers referencing this JV's voucher number
      const settlements = await this.prisma.cashBankVoucher.findMany({
        where: {
          companyId,
          partyId,
          referenceBillNo: jv.voucherNumber,
          isDeleted: false
        }
      });

      const totalPaid = settlements.reduce((sum, s) => sum + Number(s.amount), 0);
      const originalAmount = Number(line.amount);
      const outstandingAmount = Math.max(0, originalAmount - totalPaid);

      if (outstandingAmount > 0) {
        list.push({
          id: jv.id,
          companyId: jv.companyId,
          financialYearId: jv.financialYearId,
          invoiceType: 'JOURNAL_VOUCHER' as any,
          voucherNumber: jv.voucherNumber,
          billNumber: jv.voucherNumber,
          invoiceDate: jv.voucherDate,
          status: jv.status,
          netAmount: originalAmount,
          outstandingAmount,
          jamaAmount: totalPaid
        });
      }
    }
    return list;
  }

  /**
   * Helper to fetch outstanding Job Work tickets for a customer/subcontractor
   */
  async listUnpaidJobs(companyId: number, partyId: number, isReceipt: boolean) {
    const whereCondition: any = {
      companyId,
      isDeleted: false,
      status: { in: [VoucherStatus.POSTED] },
    };

    if (isReceipt) {
      whereCondition.partyId = partyId;
    } else {
      whereCondition.subcontractorPartyId = partyId;
    }

    const jobVouchers = await this.prisma.jobVoucher.findMany({
      where: whereCondition,
      include: { additionalCharges: true },
      orderBy: { voucherDate: 'asc' },
    });

    const list = [];
    for (const jv of jobVouchers) {
      const voucherNum = jv.voucherNumber || jv.billNumber;

      // Check if an OutstandingBill exists for this job voucher
      const ob = await this.prisma.outstandingBill.findFirst({
        where: {
          companyId,
          sourceVoucherId: jv.id,
          sourceVoucherType: isReceipt ? 'JOB_INCOME' : 'JOB_EXPENSE',
        },
      });

      let originalAmount = 0;
      let totalPaid = 0;
      let outstandingAmount = 0;

      if (ob) {
        originalAmount = Number(ob.originalAmount);
        totalPaid = Number(ob.allocatedAmount || 0);
        outstandingAmount = Number(ob.outstandingAmount);
      } else {
        const settlements = await this.prisma.cashBankVoucher.findMany({
          where: {
            companyId,
            partyId,
            OR: [
              { referenceBillNo: voucherNum },
              { referenceBillNo: `JW-EXP-${voucherNum}` },
            ],
            isDeleted: false,
          },
        });
        totalPaid = settlements.reduce((sum, s) => sum + Number(s.amount), 0);

        if (isReceipt) {
          originalAmount = Number(jv.netAmount || jv.totalAmount);
        } else {
          // Vendor side: base + additional charges + vendor GST
          const baseContractor = (Number(jv.inwardRoughCarats || 0) * Number(jv.contractorExpenseRate || 0)) || Number(jv.contractorExpenseTotal);
          const vendorExtras = ((jv as any).additionalCharges || []).filter((c: any) => c.chargeTarget === 'VENDOR' || c.chargeTarget === 'BOTH');
          const addlVendorTotal = vendorExtras.reduce((s: number, c: any) => s + Number(c.amount || 0), 0);
          let addlVendorGst = 0;
          for (const c of vendorExtras) {
            if (c.applyGst !== false) {
              const r = Number(c.gstPct ?? jv.gstRate ?? 0);
              if (r > 0) addlVendorGst += (Number(c.amount || 0) * r) / 100;
            }
          }
          originalAmount = Math.round(baseContractor + addlVendorTotal + addlVendorGst);
        }
        outstandingAmount = Math.max(0, originalAmount - totalPaid);
      }

      if (outstandingAmount > 0) {
        list.push({
          id: jv.id,
          companyId: jv.companyId,
          financialYearId: jv.financialYearId,
          invoiceType: (isReceipt ? 'JOB_WORK_INCOME' : 'JOB_WORK_EXPENSE') as any,
          voucherNumber: voucherNum,
          billNumber: voucherNum,
          invoiceDate: jv.voucherDate,
          status: jv.status,
          netAmount: originalAmount,
          outstandingAmount,
          jamaAmount: totalPaid,
          customerId: partyId,
          transactionCurrency: jv.transactionCurrency || 'INR',
          exchangeRate: Number(jv.exchangeRate) || 1.0,
        });
      }
    }
    return list;
  }

  /**
   * Fetch outstanding purchase invoices for a supplier
   */
  async listUnpaidPurchases(companyId: number, supplierId: number) {
    const purchases = await this.prisma.purchaseInvoice.findMany({
      where: {
        companyId,
        supplierId: supplierId,
        invoiceType: InvoiceType.PURCHASE_INVOICE,
        isDeleted: false,
        status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] },
        outstandingAmount: { gt: 0 }
      },
      orderBy: { invoiceDate: 'asc' }
    });

    // Normalize for frontend: map supplierId -> customerId
    const normalizedPurchases = purchases.map((p: any) => ({ ...p, customerId: p.supplierId }));

    const jvs = await this.listUnpaidJVs(companyId, supplierId, false);
    const jobs = await this.listUnpaidJobs(companyId, supplierId, false);
    return [...normalizedPurchases, ...jvs, ...jobs];
  }

  /**
   * Fetch outstanding sale invoices for a customer
   */
  async listUnpaidSales(companyId: number, customerId: number) {
    const sales = await this.prisma.saleInvoice.findMany({
      where: {
        companyId,
        customerId,
        // CB-05: sale debit notes are bills too and can be settled
        invoiceType: { in: SALE_SETTLE_TYPES },
        isDeleted: false,
        status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] },
        outstandingAmount: { gt: 0 }
      },
      orderBy: { invoiceDate: 'asc' }
    });

    const jvs = await this.listUnpaidJVs(companyId, customerId, true);
    const jobs = await this.listUnpaidJobs(companyId, customerId, true);
    return [...sales, ...jvs, ...jobs];
  }

  /**
   * Fetch outstanding credit notes & debit notes for a party
   */
  async listPartyNotes(companyId: number, partyId: number) {
    // Sale-type notes from sale_invoices table
    const saleNotes = await this.prisma.saleInvoice.findMany({
      where: {
        companyId,
        customerId: partyId,
        isDeleted: false,
        invoiceType: { in: [InvoiceType.SALE_RETURN, InvoiceType.SALE_DEBIT_NOTE] },
        status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] },
        outstandingAmount: { gt: 0 }
      },
      orderBy: { invoiceDate: 'asc' }
    });

    // Purchase-type notes from purchase_invoices table
    const purchaseNotes = await this.prisma.purchaseInvoice.findMany({
      where: {
        companyId,
        supplierId: partyId,
        isDeleted: false,
        invoiceType: { in: [InvoiceType.PURCHASE_RETURN, InvoiceType.PURCHASE_DEBIT_NOTE] },
        status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] },
        outstandingAmount: { gt: 0 }
      },
      orderBy: { invoiceDate: 'asc' }
    });

    // Normalize purchase notes for frontend
    const normalizedPurchaseNotes = purchaseNotes.map((n: any) => ({ ...n, customerId: n.supplierId }));

    return [...saleNotes, ...normalizedPurchaseNotes];
  }

  /**
   * Fetch historical payment entries against a specific invoice
   */
  async getPaymentsForInvoice(companyId: number, invoiceNo: string) {
    return this.prisma.cashBankVoucher.findMany({
      where: {
        companyId,
        referenceBillNo: invoiceNo,
        isDeleted: false
      },
      orderBy: { voucherDate: 'asc' },
      include: {
        cashBankAccount: true
      }
    });
  }

  /**
   * Fetch current running balance of a Cash/Bank account.
   * For a USD ledger the balance is returned in USD unless `inBase` is true,
   * in which case the INR book balance is returned (CB-07: stable INR tile).
   */
  async getRunningBalance(companyId: number, cashBankAccountId: number, inBase = false): Promise<number> {
    const account = await this.prisma.account.findFirst({
      where: { id: cashBankAccountId, companyId }
    });
    if (!account) return 0;

    const isUsdAccount = !inBase && ((account as any).currency === 'USD' || account.accountName.toLowerCase().includes('usd'));
    const opening = Number(account.openingBalanceAmount) || 0;
    const isOpeningDebit = account.openingBalanceType !== DebitCreditType.CREDIT;

    let totalDebits = 0;
    let totalCredits = 0;

    if (isUsdAccount) {
      const glEntries = await this.prisma.generalLedgerEntry.findMany({
        where: { companyId, accountId: cashBankAccountId },
        select: { debitCreditType: true, amount: true, originalAmount: true }
      });
      for (const e of glEntries) {
        const val = e.originalAmount !== null && e.originalAmount !== undefined ? Number(e.originalAmount) : Number(e.amount);
        if (e.debitCreditType === DebitCreditType.DEBIT) {
          totalDebits += val;
        } else {
          totalCredits += val;
        }
      }
    } else {
      const debits = await this.prisma.generalLedgerEntry.aggregate({
        where: { companyId, accountId: cashBankAccountId, debitCreditType: DebitCreditType.DEBIT },
        _sum: { amount: true }
      });

      const credits = await this.prisma.generalLedgerEntry.aggregate({
        where: { companyId, accountId: cashBankAccountId, debitCreditType: DebitCreditType.CREDIT },
        _sum: { amount: true }
      });

      totalDebits = Number(debits._sum.amount) || 0;
      totalCredits = Number(credits._sum.amount) || 0;
    }

    const balance = isOpeningDebit ? (opening + totalDebits - totalCredits) : (-opening + totalDebits - totalCredits);
    return round2(balance);
  }

  /**
   * Generate the next voucher number for a cash/bank transaction type.
   * CB-04 / SET-01: each type (CP / CR / BP / BR) has its own numbering rule and
   * series. NUM-01: the loan book calls this too, so loan-generated vouchers
   * share the same series as manual ones.
   */
  async generateVoucherNumber(
    companyId: number,
    financialYearId: number,
    type: CashBankType,
    date: Date = new Date(),
    tx?: Prisma.TransactionClient,
  ): Promise<string> {
    const meta = CASH_BANK_TYPE_META[type];
    if (!meta) throw new BadRequestException('Invalid cash/bank voucher type');

    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });
    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const config = await getOrInitializeVoucherConfig(this.prisma, companyId, financialYearId, meta.vType, meta.code);
    if (!config) {
      throw new BadRequestException('Voucher configuration not found');
    }

    const nextNum = await nextVoucherSequenceNumber(tx ?? this.prisma, companyId, financialYearId, meta.vType);

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    return formatVoucherNumber(nextNum, config, yearSuffix, meta.code, company.companyCode, date);
  }

  /**
   * Preview the next number without consuming it. When a voucher date is given,
   * the preview uses the series of the FY that contains that date (FY-01).
   */
  async previewVoucherNumber(companyId: number, financialYearId: number, transactionType: CashBankType, date?: Date | string): Promise<string> {
    const meta = CASH_BANK_TYPE_META[transactionType];
    if (!meta) throw new BadRequestException('Invalid cash/bank voucher type');

    let fyId = Number(financialYearId);
    const key = toDateKey(date ?? null);
    if (key) {
      const day = new Date(`${key}T00:00:00.000Z`);
      const byDate = await this.prisma.financialYear.findFirst({
        where: { companyId, isDeleted: false, fromDate: { lte: day }, toDate: { gte: day } },
      });
      if (byDate) fyId = byDate.id;
    }

    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: fyId } });
    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const config = await getOrInitializeVoucherConfig(this.prisma, companyId, fyId, meta.vType, meta.code);
    const sequence = await this.prisma.voucherNumberSequence.findFirst({
      where: { companyId, financialYearId: fyId, voucherType: meta.vType },
    });
    const nextNum = (sequence?.currentNumber || 0) + 1;

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    return formatVoucherNumber(nextNum, config, yearSuffix, meta.code, company.companyCode, key ? new Date(`${key}T00:00:00.000Z`) : new Date());
  }

  /**
   * Create a Cash/Bank Voucher entry and post balanced GL records
   */
  async create(companyId: number, data: Record<string, any>) {
    const transactionType = data.transactionType as CashBankType;
    if (!CASH_BANK_TYPE_META[transactionType]) {
      throw new BadRequestException('Invalid cash/bank voucher type');
    }

    // FY-01 / FY-02: the voucher belongs to the FY that contains its date; that
    // FY must exist, be open and not locked on that date.
    const fy = await assertDateOpenForPosting(this.prisma, companyId, data.voucherDate);
    const financialYearId = fy.id;
    const voucherDate = new Date(`${toDateKey(data.voucherDate)}T00:00:00.000Z`);

    const partyId = Number(data.partyId);
    const cashBankAccountId = Number(data.cashBankAccountId);
    const amount = round2(Number(data.amount) || 0);
    const manualVoucherNo = data.manualVoucherNo || '';
    const narration = data.narration || '';
    const referenceBillNo = data.referenceBillNo || '';

    // Combined note adjustment parameters
    const adjustedNoteAmount = data.adjustedNoteAmount ? round2(Number(data.adjustedNoteAmount)) : 0;
    const isCreditAdjustment = data.isCreditAdjustment === true;

    // TDS deduction parameters (e.g., Sec 194C / 194Q / 194H / 194J)
    const tdsApplicable = data.tdsApplicable === true || Boolean(data.tdsSection && Number(data.tdsAmount) > 0);
    const tdsSection = data.tdsSection ? String(data.tdsSection).trim() : null;
    const tdsRate = data.tdsRate !== undefined && data.tdsRate !== null ? Number(data.tdsRate) : null;
    const tdsAmount = tdsApplicable && data.tdsAmount !== undefined && data.tdsAmount !== null ? Number(data.tdsAmount) : 0;
    const grossSettlementAmount = data.grossSettlementAmount !== undefined && data.grossSettlementAmount !== null
      ? Number(data.grossSettlementAmount)
      : (tdsAmount > 0 ? amount + tdsAmount : null);

    if (!partyId || !cashBankAccountId) {
      throw new BadRequestException('Party account and Cash/Bank ledger must be selected');
    }
    if (partyId === cashBankAccountId) {
      throw new BadRequestException('Party and Cash/Bank ledger cannot be the same');
    }
    if (amount <= 0) {
      throw new BadRequestException('Voucher amount must be greater than zero');
    }
    if (adjustedNoteAmount < 0) {
      throw new BadRequestException('Note adjustment cannot be negative');
    }

    const isCash = transactionType === CashBankType.CASH_PAYMENT || transactionType === CashBankType.CASH_RECEIPT;
    await this.assertCashBankLedger(companyId, cashBankAccountId, isCash);

    // CB-02: INR vouchers always use rate 1; USD vouchers must carry a real rate
    // (never a silent fallback).
    const transactionCurrency: 'INR' | 'USD' = data.transactionCurrency === 'USD' ? 'USD' : 'INR';
    let exchangeRate = 1;
    if (transactionCurrency === 'USD') {
      exchangeRate = Number(data.exchangeRate);
      if (!(exchangeRate > 0)) {
        throw new BadRequestException('Enter the exchange rate (₹ per $) for a USD voucher');
      }
    }
    const amountAlt = round2(amount * exchangeRate);
    const paymentMode = data.paymentMode || null;
    const chequeNumber = data.chequeNumber || null;
    const chequeDate = data.chequeDate ? new Date(data.chequeDate) : null;
    const utrNumber = data.utrNumber || null;
    const transactionRef = data.transactionRef || null;

    // Map CashBankType to corresponding VoucherType for GL Entries
    const vType = CASH_BANK_TYPE_META[transactionType].vType;
    const isPurchase = transactionType === CashBankType.CASH_PAYMENT || transactionType === CashBankType.BANK_PAYMENT;
    const isReceipt = !isPurchase;

    // CB-03: purchase returns / purchase credit notes only ever reduce a payment.
    const noteTypes = adjustedNoteAmount > 0 ? noteTypesFor(isPurchase, isCreditAdjustment) : [];
    if (adjustedNoteAmount > 0 && noteTypes.length === 0) {
      throw new BadRequestException('Purchase returns and purchase credit notes reduce the amount payable. Apply them as a credit offset.');
    }

    // Look up the bill being settled (sale/purchase invoice or sale debit note)
    const settleTypes = isPurchase ? PURCHASE_SETTLE_TYPES : SALE_SETTLE_TYPES;
    let billRate: number | null = null;
    if (referenceBillNo) {
      const bill: any = isPurchase
        ? await this.prisma.purchaseInvoice.findFirst({ where: { companyId, voucherNumber: referenceBillNo, invoiceType: { in: settleTypes }, isDeleted: false } })
        : await this.prisma.saleInvoice.findFirst({ where: { companyId, voucherNumber: referenceBillNo, invoiceType: { in: settleTypes }, isDeleted: false } });
      if (bill) {
        const billCurrency = bill.transactionCurrency || 'INR';
        if (billCurrency !== transactionCurrency) {
          throw new BadRequestException(`Bill ${referenceBillNo} is in ${billCurrency}. Enter this voucher in ${billCurrency}.`);
        }
        if (billCurrency === 'USD' && Number(bill.exchangeRate) > 0) {
          billRate = Number(bill.exchangeRate);
        }
      }
    }

    // FX-01: the party is settled at the bill's rate; the difference to the rate
    // actually received/paid goes to the Forex Gain/Loss ledger.
    // TDS deducted by the payer is settled against the party along with the cash.
    const glTds = round2(tdsAmount * exchangeRate);
    const partyAmountInr = billRate !== null ? round2((amount + tdsAmount) * billRate) : round2(amountAlt + glTds);
    const forexDiff = round2(amountAlt + glTds - partyAmountInr);
    const forexLedgerId = Math.abs(forexDiff) >= 0.01
      ? await getOrCreateDefaultAccount(this.prisma, companyId, FOREX_GAIN_LOSS_LEDGER.name, FOREX_GAIN_LOSS_LEDGER.group)
      : null;

    const isManual = data.isManualBillNumber === true;
    const voucherNumber = isManual && data.billNumber
      ? String(data.billNumber)
      : await this.generateVoucherNumber(companyId, financialYearId, transactionType, voucherDate);

    return this.prisma.$transaction(async (tx) => {
      let parsedNarration: string[] = [];
      if (narration) {
        try {
          const parsed = JSON.parse(narration);
          if (Array.isArray(parsed)) {
            parsedNarration = parsed;
          } else {
            parsedNarration = [String(parsed)];
          }
        } catch {
          parsedNarration = [narration];
        }
      }
      if (adjustedNoteAmount > 0) {
        parsedNarration.push(`Applied Notes adjustment: ₹${adjustedNoteAmount} (${isCreditAdjustment ? 'Credit' : 'Debit'} Note Offset)`);
      }
      if (tdsAmount > 0) {
        parsedNarration.push(`Deducted TDS Sec ${tdsSection || '194C'}${tdsRate ? ` @ ${tdsRate}%` : ''}: ₹${tdsAmount}`);
      }

      // Gross amount settled against the bill: cash + credit offset, or cash − debit addition
      const baseSettlement = round2(grossSettlementAmount || (amount + tdsAmount));
      const totalSettlementApplied = round2(isCreditAdjustment
        ? baseSettlement + adjustedNoteAmount
        : baseSettlement - adjustedNoteAmount);

      // Update source invoice outstanding amount (if linked)
      let billSettled = 0;
      if (referenceBillNo && totalSettlementApplied > 0) {
        if (isPurchase) {
          const inv = await tx.purchaseInvoice.findFirst({
            where: { companyId, voucherNumber: referenceBillNo, invoiceType: { in: settleTypes }, isDeleted: false }
          });
          if (inv) {
            // CB-06: never apply more than the bill's outstanding; any excess stays on account.
            billSettled = round2(Math.min(totalSettlementApplied, Math.max(0, Number(inv.outstandingAmount))));
            const nextJama = round2(Number(inv.jamaAmount) + billSettled);
            const nextOutstanding = Math.max(0, round2(Number(inv.netAmount) - nextJama));
            let nextStatus: PaymentStatus = PaymentStatus.PARTIAL;
            if (nextOutstanding <= 0) nextStatus = PaymentStatus.PAID;
            else if (nextJama === 0) nextStatus = PaymentStatus.UNPAID;

            await tx.purchaseInvoice.update({
              where: { id: inv.id },
              data: { jamaAmount: nextJama, outstandingAmount: nextOutstanding, paymentStatus: nextStatus }
            });
          }
        } else {
          const inv = await tx.saleInvoice.findFirst({
            where: { companyId, voucherNumber: referenceBillNo, invoiceType: { in: settleTypes }, isDeleted: false }
          });
          if (inv) {
            billSettled = round2(Math.min(totalSettlementApplied, Math.max(0, Number(inv.outstandingAmount))));
            const nextJama = round2(Number(inv.jamaAmount) + billSettled);
            const nextOutstanding = Math.max(0, round2(Number(inv.netAmount) - nextJama));
            let nextStatus: PaymentStatus = PaymentStatus.PARTIAL;
            if (nextOutstanding <= 0) nextStatus = PaymentStatus.PAID;
            else if (nextJama === 0) nextStatus = PaymentStatus.UNPAID;

            await tx.saleInvoice.update({
              where: { id: inv.id },
              data: { jamaAmount: nextJama, outstandingAmount: nextOutstanding, paymentStatus: nextStatus }
            });
          }
        }

        // Also sync outstandingBill table if the same bill number exists there
        const ob = await tx.outstandingBill.findFirst({
          where: { companyId, billNumber: referenceBillNo }
        });
        if (ob) {
          const obApplied = billSettled > 0 ? billSettled : totalSettlementApplied;
          const nextAllocated = round2(Number(ob.allocatedAmount || 0) + obApplied);
          const nextOutstanding = Math.max(0, round2(Number(ob.originalAmount) - nextAllocated));
          let nextStatus: PaymentStatus = PaymentStatus.PARTIAL;
          if (nextOutstanding <= 0) nextStatus = PaymentStatus.PAID;
          else if (nextAllocated === 0) nextStatus = PaymentStatus.UNPAID;

          await tx.outstandingBill.update({
            where: { id: ob.id },
            data: { allocatedAmount: nextAllocated, outstandingAmount: nextOutstanding, status: nextStatus }
          });
        }
      }
      if (referenceBillNo && billSettled > 0) {
        parsedNarration.push(`Bill settlement applied: ${billSettled} to ${referenceBillNo}`);
      }

      const voucher = await tx.cashBankVoucher.create({
        data: {
          companyId,
          financialYearId,
          transactionType,
          voucherNumber,
          manualVoucherNo,
          voucherDate,
          status: VoucherStatus.POSTED,
          partyId,
          cashBankAccountId,
          amount, // Net cash physically paid / collected
          narration: JSON.stringify(parsedNarration),
          referenceBillNo,
          transactionCurrency,
          exchangeRate,
          amountAlt,
          paymentMode,
          chequeNumber,
          chequeDate,
          utrNumber,
          transactionRef,
          tdsApplicable,
          tdsSection,
          tdsRate,
          tdsAmount,
          grossSettlementAmount,
        }
      });

      // Distribute note adjustment amount across active returns/notes using FIFO (First In First Out)
      if (adjustedNoteAmount > 0) {
        let activeNotes: any[];
        if (isPurchase) {
          activeNotes = await tx.purchaseInvoice.findMany({
            where: {
              companyId, supplierId: partyId, isDeleted: false,
              invoiceType: { in: noteTypes },
              transactionCurrency, // CB-07: offset only notes in the voucher currency
              status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] },
              outstandingAmount: { gt: 0 }
            },
            orderBy: { invoiceDate: 'asc' }
          });
        } else {
          activeNotes = await tx.saleInvoice.findMany({
            where: {
              companyId, customerId: partyId, isDeleted: false,
              invoiceType: { in: noteTypes },
              transactionCurrency,
              status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] },
              outstandingAmount: { gt: 0 }
            },
            orderBy: { invoiceDate: 'asc' }
          });
        }

        const available = round2(activeNotes.reduce((s, n) => s + Number(n.outstandingAmount), 0));
        if (adjustedNoteAmount > available + 0.01) {
          throw new BadRequestException(`Note adjustment ₹${adjustedNoteAmount} is more than the available note balance ₹${available}`);
        }

        let remainingAllocation = adjustedNoteAmount;
        for (const note of activeNotes) {
          if (remainingAllocation <= 0) break;
          const noteOutstanding = Number(note.outstandingAmount);
          const applyToThisNote = Math.min(noteOutstanding, remainingAllocation);

          const nextNoteJama = round2(Number(note.jamaAmount) + applyToThisNote);
          const nextNoteOutstanding = Math.max(0, round2(Number(note.netAmount) - nextNoteJama));
          let nextNoteStatus: PaymentStatus = PaymentStatus.PARTIAL;
          if (nextNoteOutstanding <= 0) nextNoteStatus = PaymentStatus.PAID;

          if (isPurchase) {
            await tx.purchaseInvoice.update({
              where: { id: note.id },
              data: { jamaAmount: nextNoteJama, outstandingAmount: nextNoteOutstanding, paymentStatus: nextNoteStatus }
            });
          } else {
            await tx.saleInvoice.update({
              where: { id: note.id },
              data: { jamaAmount: nextNoteJama, outstandingAmount: nextNoteOutstanding, paymentStatus: nextNoteStatus }
            });
          }

          remainingAllocation = round2(remainingAllocation - applyToThisNote);
        }
      }

      // ── General Ledger ─────────────────────────────────────────
      // Notes were already posted to the party ledger when they were saved; the
      // offset only knocks them off bill-wise, so the GL moves by the cash only.
      // 1. Cash/Bank ledger chosen on the voucher (net cash flow, at the voucher rate)
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: cashBankAccountId,
          voucherDate,
          debitCreditType: isReceipt ? DebitCreditType.DEBIT : DebitCreditType.CREDIT,
          amount: amountAlt,
          originalCurrency: transactionCurrency,
          originalAmount: amount,
          exchangeRate,
          sourceVoucherType: vType,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucherNumber,
          narration: `${transactionType} posting ${voucherNumber}`,
        }
      });

      // 1b. TDS deducted by the payer (cash is net of TDS; party is settled gross)
      if (tdsAmount > 0) {
        const tdsLedgerName = `TDS Payable - Sec ${tdsSection || '194C'}`;
        const tdsLedgerId = await getOrCreateDefaultAccount(tx as any, companyId, tdsLedgerName, 'Duties & Taxes', 'LIABILITY');
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: tdsLedgerId,
            voucherDate,
            debitCreditType: isPurchase ? DebitCreditType.CREDIT : DebitCreditType.DEBIT,
            amount: glTds,
            originalCurrency: transactionCurrency || 'INR',
            originalAmount: tdsAmount,
            exchangeRate: exchangeRate || 1.0,
            sourceVoucherType: vType,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucherNumber,
            narration: `TDS deducted under Sec ${tdsSection || '194C'}${tdsRate ? ` @ ${tdsRate}%` : ''} on ${voucherNumber}`,
          }
        });
      }

      // 2. Party ledger (gross of TDS; at the bill's rate when settling a USD bill)
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: partyId,
          voucherDate,
          debitCreditType: isReceipt ? DebitCreditType.CREDIT : DebitCreditType.DEBIT,
          amount: partyAmountInr,
          originalCurrency: transactionCurrency,
          originalAmount: round2(amount + tdsAmount),
          exchangeRate: billRate ?? exchangeRate,
          sourceVoucherType: vType,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucherNumber,
          narration: adjustedNoteAmount > 0
            ? `${transactionType} party posting ${voucherNumber} (note offset ₹${adjustedNoteAmount} knocked off bill-wise)`
            : `${transactionType} party posting ${voucherNumber}${tdsAmount > 0 ? ` (TDS deducted ₹${tdsAmount})` : ""}`,
        }
      });

      // 3. FX-01: exchange difference on settlement
      if (forexLedgerId && Math.abs(forexDiff) >= 0.01) {
        // Receipt: cash INR > party INR → gain (Cr). Payment: cash INR > party INR → loss (Dr).
        const forexDc = isReceipt
          ? (forexDiff > 0 ? DebitCreditType.CREDIT : DebitCreditType.DEBIT)
          : (forexDiff > 0 ? DebitCreditType.DEBIT : DebitCreditType.CREDIT);
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: forexLedgerId,
            voucherDate,
            debitCreditType: forexDc,
            amount: Math.abs(forexDiff),
            originalCurrency: 'INR',
            originalAmount: Math.abs(forexDiff),
            exchangeRate: 1,
            sourceVoucherType: vType,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucherNumber,
            narration: `Exchange ${forexDc === DebitCreditType.CREDIT ? 'gain' : 'loss'} on ${referenceBillNo} (bill @ ${billRate}, settled @ ${exchangeRate})`,
          }
        });
      }

      return voucher;
    });
  }

  /**
   * Delete Cash/Bank Voucher and reverse GL entries
   */
  async delete(id: number, companyId: number) {
    await assertExistingVoucherOpen(this.prisma, companyId, 'cashbank', id);

    const voucher = await this.prisma.cashBankVoucher.findFirst({
      where: { id, companyId, isDeleted: false }
    });
    if (!voucher) throw new BadRequestException('Voucher not found');

    // Loan-generated vouchers carry their GL under the loan; delete them from the Loan Book.
    if (voucher.narration && /^(\["?)?Loan (Inception|Repayment)/.test(voucher.narration)) {
      throw new BadRequestException('This voucher was created by the Loan Book. Delete or change it from the Loan Book.');
    }

    const transactionType = voucher.transactionType;
    const vType = CASH_BANK_TYPE_META[transactionType].vType;

    const referenceBillNo = voucher.referenceBillNo;
    const amount = Number(voucher.amount);

    // Extract note adjustment / bill settlement from the narration log
    let adjustedNoteAmount = 0;
    let isCreditAdjustment = false;
    let loggedBillSettlement: number | null = null;
    if (voucher.narration) {
      try {
        const parsed = JSON.parse(voucher.narration);
        if (Array.isArray(parsed)) {
          const adjustmentLog = parsed.find((s: string) => typeof s === 'string' && s.includes('Applied Notes adjustment'));
          if (adjustmentLog) {
            const amtMatch = adjustmentLog.match(/₹([\d.]+)/);
            if (amtMatch) adjustedNoteAmount = Number(amtMatch[1]);
            isCreditAdjustment = adjustmentLog.includes('Credit');
          }
          const settleLog = parsed.find((s: string) => typeof s === 'string' && s.startsWith('Bill settlement applied:'));
          if (settleLog) {
            const m = settleLog.match(/Bill settlement applied: ([\d.]+)/);
            if (m) loggedBillSettlement = Number(m[1]);
          }
        }
      } catch {
        // Narration is a plain text, no adjustment log was saved
      }
    }

    const isPurchase = transactionType === CashBankType.CASH_PAYMENT || transactionType === CashBankType.BANK_PAYMENT;
    const settleTypes = isPurchase ? PURCHASE_SETTLE_TYPES : SALE_SETTLE_TYPES;

    return this.prisma.$transaction(async (tx) => {
      // Revert source invoice outstanding amount (if linked)
      if (referenceBillNo) {
        const baseSettlement = Number(voucher.grossSettlementAmount) || (amount + Number(voucher.tdsAmount || 0));
        const totalSettlementApplied = loggedBillSettlement ?? round2(isCreditAdjustment
          ? baseSettlement + adjustedNoteAmount
          : baseSettlement - adjustedNoteAmount);

        if (isPurchase) {
          const inv = await tx.purchaseInvoice.findFirst({
            where: { companyId, voucherNumber: referenceBillNo, invoiceType: { in: settleTypes }, isDeleted: false }
          });
          if (inv) {
            const nextJama = Math.max(0, round2(Number(inv.jamaAmount) - totalSettlementApplied));
            const nextOutstanding = Math.max(0, round2(Number(inv.netAmount) - nextJama));
            let nextStatus: PaymentStatus = PaymentStatus.PARTIAL;
            if (nextOutstanding <= 0) nextStatus = PaymentStatus.PAID;
            else if (nextJama === 0) nextStatus = PaymentStatus.UNPAID;

            await tx.purchaseInvoice.update({
              where: { id: inv.id },
              data: { jamaAmount: nextJama, outstandingAmount: nextOutstanding, paymentStatus: nextStatus }
            });
          }
        } else {
          const inv = await tx.saleInvoice.findFirst({
            where: { companyId, voucherNumber: referenceBillNo, invoiceType: { in: settleTypes }, isDeleted: false }
          });
          if (inv) {
            const nextJama = Math.max(0, round2(Number(inv.jamaAmount) - totalSettlementApplied));
            const nextOutstanding = Math.max(0, round2(Number(inv.netAmount) - nextJama));
            let nextStatus: PaymentStatus = PaymentStatus.PARTIAL;
            if (nextOutstanding <= 0) nextStatus = PaymentStatus.PAID;
            else if (nextJama === 0) nextStatus = PaymentStatus.UNPAID;

            await tx.saleInvoice.update({
              where: { id: inv.id },
              data: { jamaAmount: nextJama, outstandingAmount: nextOutstanding, paymentStatus: nextStatus }
            });
          }
        }

        const ob = await tx.outstandingBill.findFirst({ where: { companyId, billNumber: referenceBillNo } });
        if (ob && totalSettlementApplied > 0) {
          const nextAllocated = Math.max(0, round2(Number(ob.allocatedAmount || 0) - totalSettlementApplied));
          const nextOutstanding = Math.max(0, round2(Number(ob.originalAmount) - nextAllocated));
          await tx.outstandingBill.update({
            where: { id: ob.id },
            data: {
              allocatedAmount: nextAllocated,
              outstandingAmount: nextOutstanding,
              status: nextOutstanding <= 0 ? PaymentStatus.PAID : (nextAllocated === 0 ? PaymentStatus.UNPAID : PaymentStatus.PARTIAL),
            }
          });
        }
      }

      // Revert distributed note adjustments
      if (adjustedNoteAmount > 0) {
        const allowedTypes = isPurchase
          ? [InvoiceType.PURCHASE_RETURN, InvoiceType.PURCHASE_DEBIT_NOTE]
          : noteTypesFor(false, isCreditAdjustment);

        // Query notes in DESCENDING order to reverse FIFO updates
        let activeNotes: any[];
        if (isPurchase) {
          activeNotes = await tx.purchaseInvoice.findMany({
            where: {
              companyId, supplierId: voucher.partyId, isDeleted: false,
              invoiceType: { in: allowedTypes },
              transactionCurrency: voucher.transactionCurrency,
              status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] }
            },
            orderBy: { invoiceDate: 'desc' }
          });
        } else {
          activeNotes = await tx.saleInvoice.findMany({
            where: {
              companyId, customerId: voucher.partyId, isDeleted: false,
              invoiceType: { in: allowedTypes },
              transactionCurrency: voucher.transactionCurrency,
              status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] }
            },
            orderBy: { invoiceDate: 'desc' }
          });
        }

        let remainingRevert = adjustedNoteAmount;
        for (const note of activeNotes) {
          if (remainingRevert <= 0) break;
          const noteJama = Number(note.jamaAmount);
          if (noteJama <= 0) continue;

          const revertFromThisNote = Math.min(noteJama, remainingRevert);

          const nextNoteJama = Math.max(0, round2(noteJama - revertFromThisNote));
          const nextNoteOutstanding = Math.max(0, round2(Number(note.netAmount) - nextNoteJama));
          let nextNoteStatus: PaymentStatus = PaymentStatus.PARTIAL;
          if (nextNoteOutstanding <= 0) nextNoteStatus = PaymentStatus.PAID;
          else if (nextNoteJama === 0) nextNoteStatus = PaymentStatus.UNPAID;

          if (isPurchase) {
            await tx.purchaseInvoice.update({
              where: { id: note.id },
              data: { jamaAmount: nextNoteJama, outstandingAmount: nextNoteOutstanding, paymentStatus: nextNoteStatus }
            });
          } else {
            await tx.saleInvoice.update({
              where: { id: note.id },
              data: { jamaAmount: nextNoteJama, outstandingAmount: nextNoteOutstanding, paymentStatus: nextNoteStatus }
            });
          }

          remainingRevert = round2(remainingRevert - revertFromThisNote);
        }
      }

      // Delete GL entries (cash/bank, party and any forex line)
      await tx.generalLedgerEntry.deleteMany({
        where: {
          companyId,
          sourceVoucherType: vType,
          sourceVoucherId: id
        }
      });

      // Soft delete voucher
      await tx.cashBankVoucher.update({
        where: { id },
        data: {
          isDeleted: true,
          deletedAt: new Date()
        }
      });

      return { success: true };
    });
  }
}
