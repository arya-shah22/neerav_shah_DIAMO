// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Cash & Bank Voucher Service (Phase 9)
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { CashBankType, VoucherStatus, DebitCreditType, VoucherType, PaymentStatus, InvoiceStatus, InvoiceType } from '@prisma/client';
import { formatVoucherNumber, nextVoucherSequenceNumber } from '../../utils/voucher-number-formatter';
import { getOrCreateDefaultAccount } from '../../utils/default-account-helper';

@Injectable()
export class CashBankService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  /**
   * Helper to safely ensure a default account exists without race condition collisions
   */
  private async ensureSingleDefaultAccount(
    companyId: number,
    accountName: string,
    groupSearchKeyword: string,
    defaultGroupName: string,
    nature: 'ASSET' | 'LIABILITY' = 'ASSET',
    dcType: DebitCreditType = DebitCreditType.DEBIT
  ): Promise<void> {
    try {
      const existing = await this.prisma.account.findFirst({
        where: { companyId, accountName }
      });
      if (existing) {
        if (existing.isDeleted) {
          await this.prisma.account.update({
            where: { id: existing.id },
            data: { isDeleted: false }
          });
        }
        return;
      }

      let group = await this.prisma.accountGroup.findFirst({
        where: { companyId, isDeleted: false, groupName: { contains: groupSearchKeyword } }
      });
      if (!group) {
        try {
          group = await this.prisma.accountGroup.create({
            data: { companyId, groupName: defaultGroupName, nature }
          });
        } catch {
          group = await this.prisma.accountGroup.findFirst({
            where: { companyId, isDeleted: false, groupName: defaultGroupName }
          });
        }
      }
      if (group) {
        try {
          await this.prisma.account.create({
            data: {
              companyId,
              accountGroupId: group.id,
              accountName,
              openingBalanceAmount: 0,
              openingBalanceType: dcType
            }
          });
        } catch (err: any) {
          // If concurrent request already created it, ignore P2002 duplicate key constraint
          if (err?.code !== 'P2002') throw err;
        }
      }
    } catch (err: any) {
      if (err?.code !== 'P2002') {
        console.warn(`[ensureDefaultAccounts] Warning for ${accountName}:`, err?.message || err);
      }
    }
  }

  /**
   * Ensure default Cash Account and Bank Account exist for a company
   */
  async ensureDefaultAccounts(companyId: number): Promise<void> {
    await this.ensureSingleDefaultAccount(companyId, 'Cash Account', 'cash', 'Cash Accounts', 'ASSET', DebitCreditType.DEBIT);
    await this.ensureSingleDefaultAccount(companyId, 'Cash Account (USD)', 'cash', 'Cash Accounts', 'ASSET', DebitCreditType.DEBIT);
    await this.ensureSingleDefaultAccount(companyId, 'Bank Account', 'bank', 'Bank Accounts', 'ASSET', DebitCreditType.DEBIT);
    await this.ensureSingleDefaultAccount(companyId, 'Bank Account (USD)', 'bank', 'Bank Accounts', 'ASSET', DebitCreditType.DEBIT);
    await this.ensureSingleDefaultAccount(companyId, 'Voucher Adjustment Clearing', 'suspense', 'Suspense Accounts', 'LIABILITY', DebitCreditType.CREDIT);
  }


  /**
   * List recent Cash & Bank vouchers
   */
  async list(companyId: number) {
    await this.ensureDefaultAccounts(companyId);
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
        invoiceType: InvoiceType.SALE_INVOICE,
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
   * Fetch current running balance of a Cash/Bank account
   */
  async getRunningBalance(companyId: number, cashBankAccountId: number): Promise<number> {
    const account = await this.prisma.account.findFirst({
      where: { id: cashBankAccountId, companyId }
    });
    if (!account) return 0;

    const isUsdAccount = (account as any).currency === 'USD' || account.accountName.toLowerCase().includes('usd');
    const opening = Number(account.openingBalanceAmount) || 0;
    const isOpeningDebit = account.openingBalanceType === DebitCreditType.DEBIT;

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

    let balance = isOpeningDebit ? (opening + totalDebits - totalCredits) : (-opening + totalDebits - totalCredits);
    return balance;
  }

  /**
   * Helper to generate sequential voucher numbers
   */
  private async generateVoucherNumber(companyId: number, financialYearId: number, type: CashBankType, date: Date = new Date()): Promise<string> {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });

    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const isCash = type === CashBankType.CASH_PAYMENT || type === CashBankType.CASH_RECEIPT;
    const vType = isCash ? VoucherType.CASH_PAYMENT : VoucherType.BANK_PAYMENT;

    const config = await this.prisma.voucherNumberConfig.upsert({
      where: {
        companyId_financialYearId_voucherType: {
          companyId,
          financialYearId,
          voucherType: vType,
        },
      },
      update: {},
      create: {
        companyId,
        financialYearId,
        voucherType: vType,
        method: 'AUTOMATIC',
        prefix: isCash ? 'CP' : 'BP',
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

    const nextNum = await nextVoucherSequenceNumber(this.prisma, companyId, financialYearId, vType);

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    const typeCode = type === CashBankType.CASH_PAYMENT ? 'CP' : type === CashBankType.CASH_RECEIPT ? 'CR' : type === CashBankType.BANK_PAYMENT ? 'BP' : 'BR';

    return formatVoucherNumber(nextNum, config, yearSuffix, typeCode, company.companyCode, date);
  }

  async previewVoucherNumber(companyId: number, financialYearId: number, transactionType: CashBankType, date: Date = new Date()): Promise<string> {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });

    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const isCash = transactionType === CashBankType.CASH_PAYMENT || transactionType === CashBankType.CASH_RECEIPT;
    const vType = isCash ? VoucherType.CASH_PAYMENT : VoucherType.BANK_PAYMENT;

    const config = await this.prisma.voucherNumberConfig.upsert({
      where: {
        companyId_financialYearId_voucherType: {
          companyId,
          financialYearId,
          voucherType: vType,
        },
      },
      update: {},
      create: {
        companyId,
        financialYearId,
        voucherType: vType,
        method: 'AUTOMATIC',
        prefix: isCash ? 'CP' : 'BP',
        separator: '-',
        digitLength: 6,
        includeYear: true,
        includeMonth: false,
        resetAnnually: true,
      },
    });

    const sequence = await this.prisma.voucherNumberSequence.findFirst({
      where: { companyId, financialYearId, voucherType: vType },
    });

    if (!config) {
      throw new BadRequestException('Voucher configuration not found');
    }

    const nextNum = (sequence?.currentNumber || 0) + 1;

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    const typeCode = transactionType === 'CASH_PAYMENT' ? 'CP' : transactionType === 'CASH_RECEIPT' ? 'CR' : transactionType === 'BANK_PAYMENT' ? 'BP' : 'BR';

    return formatVoucherNumber(nextNum, config, yearSuffix, typeCode, company.companyCode, date);
  }

  /**
   * Create a Cash/Bank Voucher entry and post balanced GL records
   */
  async create(companyId: number, data: Record<string, any>) {
    const financialYearId = Number(data.financialYearId);
    const voucherDate = new Date(data.voucherDate);
    const transactionType = data.transactionType as CashBankType;
    const partyId = Number(data.partyId);
    const cashBankAccountId = Number(data.cashBankAccountId);
    const amount = Number(data.amount) || 0;
    const manualVoucherNo = data.manualVoucherNo || '';
    const narration = data.narration || '';
    const referenceBillNo = data.referenceBillNo || '';

    // Combined note adjustment parameters
    const adjustedNoteAmount = data.adjustedNoteAmount ? Number(data.adjustedNoteAmount) : 0;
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
      throw new BadRequestException('Party account and Cash/Bank account must be selected');
    }
    if (amount <= 0) {
      throw new BadRequestException('Voucher amount must be greater than zero');
    }

    const transactionCurrency = (data.transactionCurrency as any) || 'INR';
    const exchangeRate = Number(data.exchangeRate) || 1.0;
    const amountAlt = data.amountAlt ? Number(data.amountAlt) : Math.round(amount * exchangeRate * 100) / 100;
    const paymentMode = data.paymentMode || null;
    const chequeNumber = data.chequeNumber || null;
    const chequeDate = data.chequeDate ? new Date(data.chequeDate) : null;
    const utrNumber = data.utrNumber || null;
    const transactionRef = data.transactionRef || null;

    const isManual = data.isManualBillNumber === true;
    const voucherNumber = isManual && data.billNumber
      ? String(data.billNumber)
      : await this.generateVoucherNumber(companyId, financialYearId, transactionType, voucherDate);

    // Map CashBankType to corresponding VoucherType for GL Entries
    let vType: VoucherType;
    if (transactionType === CashBankType.CASH_PAYMENT) vType = VoucherType.CASH_PAYMENT;
    else if (transactionType === CashBankType.CASH_RECEIPT) vType = VoucherType.CASH_RECEIPT;
    else if (transactionType === CashBankType.BANK_PAYMENT) vType = VoucherType.BANK_PAYMENT;
    else vType = VoucherType.BANK_RECEIPT;

    const isPurchase = transactionType === CashBankType.CASH_PAYMENT || transactionType === CashBankType.BANK_PAYMENT;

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

      // Effective settlement applied to invoice / outstanding bills (Gross + note adjustments)
      const baseSettlement = grossSettlementAmount || (amount + tdsAmount);
      const totalSettlementApplied = isCreditAdjustment 
        ? baseSettlement + adjustedNoteAmount 
        : baseSettlement - adjustedNoteAmount;

      // Update source invoice outstanding amount (if linked)
      if (referenceBillNo) {
        const invType = isPurchase ? InvoiceType.PURCHASE_INVOICE : InvoiceType.SALE_INVOICE;

        if (isPurchase) {
          const inv = await tx.purchaseInvoice.findFirst({
            where: { companyId, voucherNumber: referenceBillNo, invoiceType: invType, isDeleted: false }
          });
          if (inv) {
            const nextJama = Number(inv.jamaAmount) + totalSettlementApplied;
            const nextOutstanding = Math.max(0, Number(inv.netAmount) - nextJama);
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
            where: { companyId, voucherNumber: referenceBillNo, invoiceType: invType, isDeleted: false }
          });
          if (inv) {
            const nextJama = Number(inv.jamaAmount) + totalSettlementApplied;
            const nextOutstanding = Math.max(0, Number(inv.netAmount) - nextJama);
            let nextStatus: PaymentStatus = PaymentStatus.PARTIAL;
            if (nextOutstanding <= 0) nextStatus = PaymentStatus.PAID;
            else if (nextJama === 0) nextStatus = PaymentStatus.UNPAID;

            await tx.saleInvoice.update({
              where: { id: inv.id },
              data: { jamaAmount: nextJama, outstandingAmount: nextOutstanding, paymentStatus: nextStatus }
            });
          }
        }

        // Also sync outstandingBill table if matching billNumber exists
        const ob = await tx.outstandingBill.findFirst({
          where: {
            companyId,
            OR: [
              { billNumber: referenceBillNo },
              { billNumber: { contains: referenceBillNo } }
            ]
          }
        });
        if (ob) {
          const nextAllocated = Number(ob.allocatedAmount || 0) + totalSettlementApplied;
          const nextOutstanding = Math.max(0, Number(ob.originalAmount) - nextAllocated);
          let nextStatus: PaymentStatus = PaymentStatus.PARTIAL;
          if (nextOutstanding <= 0) nextStatus = PaymentStatus.PAID;
          else if (nextAllocated === 0) nextStatus = PaymentStatus.UNPAID;

          await tx.outstandingBill.update({
            where: { id: ob.id },
            data: { allocatedAmount: nextAllocated, outstandingAmount: nextOutstanding, status: nextStatus }
          });
        }
      }

      // Distribute note adjustment amount across active returns/notes using FIFO (First In First Out)
      if (adjustedNoteAmount > 0) {
        const allowedTypes = isPurchase 
          ? (isCreditAdjustment ? [InvoiceType.PURCHASE_DEBIT_NOTE] : [InvoiceType.PURCHASE_RETURN])
          : (isCreditAdjustment ? [InvoiceType.SALE_RETURN] : [InvoiceType.SALE_DEBIT_NOTE]);

        // Query and update notes in the correct table
        let activeNotes: any[];
        if (isPurchase) {
          activeNotes = await tx.purchaseInvoice.findMany({
            where: {
              companyId, supplierId: partyId, isDeleted: false,
              invoiceType: { in: allowedTypes },
              status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] },
              outstandingAmount: { gt: 0 }
            },
            orderBy: { invoiceDate: 'asc' }
          });
        } else {
          activeNotes = await tx.saleInvoice.findMany({
            where: {
              companyId, customerId: partyId, isDeleted: false,
              invoiceType: { in: allowedTypes },
              status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] },
              outstandingAmount: { gt: 0 }
            },
            orderBy: { invoiceDate: 'asc' }
          });
        }

        let remainingAllocation = adjustedNoteAmount;
        for (const note of activeNotes) {
          if (remainingAllocation <= 0) break;
          const noteOutstanding = Number(note.outstandingAmount);
          const applyToThisNote = Math.min(noteOutstanding, remainingAllocation);

          const nextNoteJama = Number(note.jamaAmount) + applyToThisNote;
          const nextNoteOutstanding = Math.max(0, Number(note.netAmount) - nextNoteJama);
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

          remainingAllocation -= applyToThisNote;
        }
      }

      // Post General Ledger Entries
      const isReceipt = transactionType === CashBankType.CASH_RECEIPT || transactionType === CashBankType.BANK_RECEIPT;

      // 1. Post to Cash/Bank Account (net cash flow)
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: cashBankAccountId,
          voucherDate,
          debitCreditType: isReceipt ? DebitCreditType.DEBIT : DebitCreditType.CREDIT,
          amount: amountAlt || amount,
          originalCurrency: transactionCurrency || 'INR',
          originalAmount: amount,
          exchangeRate: exchangeRate || 1.0,
          sourceVoucherType: vType,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucherNumber,
          narration: `${transactionType} posting ${voucherNumber}`,
        }
      });

      // 1b. Post TDS Liability if TDS deducted
      const glTds = Math.round(tdsAmount * (exchangeRate || 1.0) * 100) / 100;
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

      // 2. Post to Party Account (adjust full settlement amount: Cash + TDS + Note Adjustment offset)
      const totalSettlementAmount = isCreditAdjustment
        ? baseSettlement + adjustedNoteAmount
        : baseSettlement - adjustedNoteAmount;
      // Note offset must be posted in base INR, same as every other GL line. Compute
      // it once and reuse it so the party credit and the offset debit cancel exactly
      const glAdjustedNote = Math.round(adjustedNoteAmount * (exchangeRate || 1.0) * 100) / 100;
      const glBaseSettlement = (amountAlt || amount) + (isPurchase ? glTds : -glTds);
      const totalSettlementAlt = glBaseSettlement + glAdjustedNote;

      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: partyId,
          voucherDate,
          debitCreditType: isReceipt ? DebitCreditType.CREDIT : DebitCreditType.DEBIT,
          amount: totalSettlementAlt,
          originalCurrency: transactionCurrency || 'INR',
          originalAmount: totalSettlementAmount,
          exchangeRate: exchangeRate || 1.0,
          sourceVoucherType: vType,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucherNumber,
          narration: `${transactionType} party posting ${voucherNumber}${adjustedNoteAmount > 0 ? ` (Includes note adjustment of ₹${adjustedNoteAmount})` : ''}${tdsAmount > 0 ? ` (TDS deducted ₹${tdsAmount})` : ''}`,
        }
      });

      // 3. Post note offset to the Party Account (on opposite side of receipt/payment to clear the note)
      if (adjustedNoteAmount > 0) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: partyId,
            voucherDate,
            debitCreditType: isReceipt ? DebitCreditType.DEBIT : DebitCreditType.CREDIT,
            amount: glAdjustedNote,
            originalCurrency: transactionCurrency || 'INR',
            originalAmount: adjustedNoteAmount,
            exchangeRate: exchangeRate || 1.0,
            sourceVoucherType: vType,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucherNumber,
            narration: `${transactionType} note adjustment offset for ${voucherNumber}`,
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
    const voucher = await this.prisma.cashBankVoucher.findFirst({
      where: { id, companyId, isDeleted: false }
    });
    if (!voucher) throw new BadRequestException('Voucher not found');

    const transactionType = voucher.transactionType;
    let vType: VoucherType;
    if (transactionType === CashBankType.CASH_PAYMENT) vType = VoucherType.CASH_PAYMENT;
    else if (transactionType === CashBankType.CASH_RECEIPT) vType = VoucherType.CASH_RECEIPT;
    else if (transactionType === CashBankType.BANK_PAYMENT) vType = VoucherType.BANK_PAYMENT;
    else vType = VoucherType.BANK_RECEIPT;

    const referenceBillNo = voucher.referenceBillNo;
    const amount = Number(voucher.amount);

    // Extract note adjustment from narration notes if saved
    let adjustedNoteAmount = 0;
    let isCreditAdjustment = false;
    if (voucher.narration) {
      try {
        const parsed = JSON.parse(voucher.narration);
        if (Array.isArray(parsed)) {
          const adjustmentLog = parsed.find((s: string) => s.includes('Applied Notes adjustment'));
          if (adjustmentLog) {
            const amtMatch = adjustmentLog.match(/₹([\d.]+)/);
            if (amtMatch) adjustedNoteAmount = Number(amtMatch[1]);
            isCreditAdjustment = adjustmentLog.includes('Credit');
          }
        }
      } catch {
        // Narration is a plain text, no adjustment log was saved
      }
    }

    const isPurchase = transactionType === CashBankType.CASH_PAYMENT || transactionType === CashBankType.BANK_PAYMENT;

    return this.prisma.$transaction(async (tx) => {
      // Revert source invoice outstanding amount (if linked)
      if (referenceBillNo) {
        const invType = isPurchase ? InvoiceType.PURCHASE_INVOICE : InvoiceType.SALE_INVOICE;

        const baseSettlement = Number(voucher.grossSettlementAmount) || (amount + Number(voucher.tdsAmount || 0));
        const totalSettlementApplied = isCreditAdjustment 
          ? baseSettlement + adjustedNoteAmount 
          : baseSettlement - adjustedNoteAmount;

        if (isPurchase) {
          const inv = await tx.purchaseInvoice.findFirst({
            where: { companyId, voucherNumber: referenceBillNo, invoiceType: invType, isDeleted: false }
          });
          if (inv) {
            const nextJama = Math.max(0, Number(inv.jamaAmount) - totalSettlementApplied);
            const nextOutstanding = Math.max(0, Number(inv.netAmount) - nextJama);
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
            where: { companyId, voucherNumber: referenceBillNo, invoiceType: invType, isDeleted: false }
          });
          if (inv) {
            const nextJama = Math.max(0, Number(inv.jamaAmount) - totalSettlementApplied);
            const nextOutstanding = Math.max(0, Number(inv.netAmount) - nextJama);
            let nextStatus: PaymentStatus = PaymentStatus.PARTIAL;
            if (nextOutstanding <= 0) nextStatus = PaymentStatus.PAID;
            else if (nextJama === 0) nextStatus = PaymentStatus.UNPAID;

            await tx.saleInvoice.update({
              where: { id: inv.id },
              data: { jamaAmount: nextJama, outstandingAmount: nextOutstanding, paymentStatus: nextStatus }
            });
          }
        }
      }

      // Revert distributed note adjustments
      if (adjustedNoteAmount > 0) {
        const allowedTypes = isPurchase 
          ? (isCreditAdjustment ? [InvoiceType.PURCHASE_DEBIT_NOTE] : [InvoiceType.PURCHASE_RETURN])
          : (isCreditAdjustment ? [InvoiceType.SALE_RETURN] : [InvoiceType.SALE_DEBIT_NOTE]);

        // Query notes in DESCENDING order to reverse FIFO updates
        let activeNotes: any[];
        if (isPurchase) {
          activeNotes = await tx.purchaseInvoice.findMany({
            where: {
              companyId, supplierId: voucher.partyId, isDeleted: false,
              invoiceType: { in: allowedTypes },
              status: { in: [InvoiceStatus.SAVED, InvoiceStatus.APPROVED] }
            },
            orderBy: { invoiceDate: 'desc' }
          });
        } else {
          activeNotes = await tx.saleInvoice.findMany({
            where: {
              companyId, customerId: voucher.partyId, isDeleted: false,
              invoiceType: { in: allowedTypes },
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

          const nextNoteJama = Math.max(0, noteJama - revertFromThisNote);
          const nextNoteOutstanding = Math.max(0, Number(note.netAmount) - nextNoteJama);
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

          remainingRevert -= revertFromThisNote;
        }
      }

      // Delete GL entries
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
