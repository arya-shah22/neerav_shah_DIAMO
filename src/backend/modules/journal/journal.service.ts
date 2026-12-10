// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Journal Voucher Service (Stage 7 / Phase 8)
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { JournalType, VoucherStatus, DebitCreditType, VoucherType, PaymentStatus } from '@prisma/client';
import { formatVoucherNumber, nextVoucherSequenceNumber } from '../../utils/voucher-number-formatter';
import { assertDateOpenForPosting, assertExistingVoucherOpen, findFinancialYearForDate, toDateKey } from '../../utils/fy-guard';
import {
  getOrCreateDefaultAccount,
  CGST_LEDGER, SGST_LEDGER, IGST_LEDGER, TDS_PAYABLE_LEDGER, TDS_RECEIVABLE_LEDGER,
} from '../../utils/default-account-helper';

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

@Injectable()
export class JournalService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  /**
   * List all journal vouchers (Bug #12 fix: removed take:20 limit)
   */
  async list(companyId: number) {
    return this.prisma.journalVoucher.findMany({
      where: { companyId, isDeleted: false },
      orderBy: { voucherDate: 'desc' },
      include: {
        lines: {
          include: { account: true }
        }
      }
    });
  }

  /**
   * Helper to generate voucher numbers for JV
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
          voucherType: VoucherType.JOURNAL_VOUCHER,
        },
      },
      update: {},
      create: {
        companyId,
        financialYearId,
        voucherType: VoucherType.JOURNAL_VOUCHER,
        method: 'AUTOMATIC',
        prefix: 'JV',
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

    const nextNum = await nextVoucherSequenceNumber(this.prisma, companyId, financialYearId, VoucherType.JOURNAL_VOUCHER);

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    return formatVoucherNumber(nextNum, config, yearSuffix, 'JV', company.companyCode, date);
  }

  async previewVoucherNumber(companyId: number, financialYearId: number, voucherDate?: Date | string): Promise<string> {
    // FY-01: preview the series of the FY that contains the voucher date
    const byDate = await findFinancialYearForDate(this.prisma, companyId, voucherDate);
    if (byDate) financialYearId = byDate.id;
    const dateKey = toDateKey(voucherDate);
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
          voucherType: VoucherType.JOURNAL_VOUCHER,
        },
      },
      update: {},
      create: {
        companyId,
        financialYearId,
        voucherType: VoucherType.JOURNAL_VOUCHER,
        method: 'AUTOMATIC',
        prefix: 'JV',
        separator: '-',
        digitLength: 6,
        includeYear: true,
        includeMonth: false,
        resetAnnually: true,
      },
    });

    const sequence = await this.prisma.voucherNumberSequence.findFirst({
      where: { companyId, financialYearId, voucherType: VoucherType.JOURNAL_VOUCHER },
    });

    if (!config) {
      throw new BadRequestException('Voucher configuration not found');
    }

    const nextNum = (sequence?.currentNumber || 0) + 1;

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    return formatVoucherNumber(nextNum, config, yearSuffix, 'JV', company.companyCode, date);
  }

  /**
   * Get pending unpaid/partially-paid bills for a specific party account
   */
  async getPendingBillsByAccount(companyId: number, accountId: number) {
    if (!companyId || !accountId) return [];

    const jvAdjustments = await this.prisma.journalVoucher.findMany({
      where: { companyId, isDeleted: false, status: VoucherStatus.POSTED },
      select: { referenceId: true, totalDebit: true }
    });

    const getJvPaid = (billNumber: string) => {
      return jvAdjustments
        .filter(j => j.referenceId && (billNumber === j.referenceId || billNumber.includes(j.referenceId) || j.referenceId.includes(billNumber)))
        .reduce((sum, j) => sum + Number(j.totalDebit), 0);
    };

    const list: any[] = [];

    // 1. Sale Invoices (Customer Receivables)
    const sales = await this.prisma.saleInvoice.findMany({
      where: {
        companyId,
        customerId: accountId,
        isDeleted: false,
        invoiceType: 'SALE_INVOICE' as any,
        status: { in: ['SAVED' as any, 'APPROVED' as any] },
        outstandingAmount: { gt: 0 }
      },
      orderBy: { invoiceDate: 'asc' }
    });
    for (const s of sales) {
      const jvPaid = getJvPaid(s.voucherNumber);
      const liveOut = Math.max(0, Number(s.outstandingAmount) - jvPaid);
      if (liveOut > 0) {
        list.push({
          id: s.id,
          companyId: s.companyId,
          financialYearId: s.financialYearId,
          invoiceType: 'SALE_INVOICE',
          billNumber: s.voucherNumber,
          billDate: s.invoiceDate,
          status: s.status,
          netAmount: Number(s.netAmount),
          outstandingAmount: liveOut,
          jamaAmount: Number(s.jamaAmount) + jvPaid,
          customerId: s.customerId,
          transactionCurrency: s.transactionCurrency || 'INR',
          exchangeRate: Number(s.exchangeRate) || 1.0,
          billType: 'DEBIT',
          sourceVoucherType: VoucherType.SALE_INVOICE,
          sourceVoucherId: s.id,
        });
      }
    }

    // 2. Purchase Invoices (Supplier Payables)
    const purchases = await this.prisma.purchaseInvoice.findMany({
      where: {
        companyId,
        supplierId: accountId,
        isDeleted: false,
        invoiceType: 'PURCHASE_INVOICE' as any,
        status: { in: ['SAVED' as any, 'APPROVED' as any] },
        outstandingAmount: { gt: 0 }
      },
      orderBy: { invoiceDate: 'asc' }
    });
    for (const p of purchases) {
      const jvPaid = getJvPaid(p.voucherNumber);
      const liveOut = Math.max(0, Number(p.outstandingAmount) - jvPaid);
      if (liveOut > 0) {
        list.push({
          id: p.id,
          companyId: p.companyId,
          financialYearId: p.financialYearId,
          invoiceType: 'PURCHASE_INVOICE',
          billNumber: p.voucherNumber,
          billDate: p.invoiceDate,
          status: p.status,
          netAmount: Number(p.netAmount),
          outstandingAmount: liveOut,
          jamaAmount: Number(p.jamaAmount) + jvPaid,
          customerId: p.supplierId,
          transactionCurrency: p.transactionCurrency || 'INR',
          exchangeRate: Number(p.exchangeRate) || 1.0,
          billType: 'CREDIT',
          sourceVoucherType: VoucherType.PURCHASE_INVOICE,
          sourceVoucherId: p.id,
        });
      }
    }

    // 3. Job Work Tickets (Client Income & Contractor Expense)
    const jobVouchers = await this.prisma.jobVoucher.findMany({
      where: {
        companyId,
        isDeleted: false,
        status: VoucherStatus.POSTED,
        OR: [
          { partyId: accountId },
          { subcontractorPartyId: accountId }
        ]
      },
      orderBy: { voucherDate: 'asc' }
    });
    for (const jv of jobVouchers) {
      const isClient = jv.partyId === accountId;
      const vNum = jv.voucherNumber || jv.billNumber;
      const settlements = await this.prisma.cashBankVoucher.findMany({
        where: { companyId, partyId: accountId, referenceBillNo: vNum, isDeleted: false }
      });
      const totalPaid = settlements.reduce((sum, s) => sum + Number(s.amount), 0) + getJvPaid(vNum);
      const origAmt = isClient ? Number(jv.netAmount || jv.totalAmount) : Number(jv.contractorExpenseTotal);
      const liveOut = Math.max(0, origAmt - totalPaid);
      if (liveOut > 0) {
        list.push({
          id: jv.id,
          companyId: jv.companyId,
          financialYearId: jv.financialYearId,
          invoiceType: isClient ? 'JOB_WORK_INCOME' : 'JOB_WORK_EXPENSE',
          billNumber: vNum,
          billDate: jv.voucherDate,
          status: jv.status,
          netAmount: origAmt,
          outstandingAmount: liveOut,
          jamaAmount: totalPaid,
          customerId: accountId,
          transactionCurrency: jv.transactionCurrency || 'INR',
          exchangeRate: Number(jv.exchangeRate) || 1.0,
          billType: isClient ? 'DEBIT' : 'CREDIT',
          sourceVoucherType: isClient ? 'JOB_WORK_INCOME' : 'JOB_WORK_EXPENSE',
          sourceVoucherId: jv.id,
        });
      }
    }

    // 4. Standalone OutstandingBill table
    const obBills = await this.prisma.outstandingBill.findMany({
      where: {
        companyId,
        accountId,
        status: { in: [PaymentStatus.UNPAID, PaymentStatus.PARTIAL] },
        outstandingAmount: { gt: 0 }
      },
      orderBy: { billDate: 'asc' }
    });
    for (const b of obBills) {
      if (!list.some(x => x.billNumber === b.billNumber)) {
        const jvPaid = getJvPaid(b.billNumber);
        const liveOut = Math.max(0, Number(b.outstandingAmount) - jvPaid);
        if (liveOut > 0) {
          const exRate = Number(b.exchangeRate) || 1.0;
          const liveAmountAlt = b.transactionCurrency === 'USD' ? Math.round(liveOut * exRate) : liveOut;
          list.push({
            ...b,
            outstandingAmount: liveOut,
            outstandingAmountAlt: liveAmountAlt,
            status: liveOut < Number(b.originalAmount) ? PaymentStatus.PARTIAL : PaymentStatus.UNPAID
          });
        }
      }
    }

    return list;
  }

  /**
   * Create a Journal Voucher entry and post balanced entries to GL & bill allocations
   */
  async create(companyId: number, data: Record<string, any>) {
    // FY-01 / FY-02: FY comes from the voucher date and must be open / unlocked
    const fy = await assertDateOpenForPosting(this.prisma, companyId, data.voucherDate);
    const financialYearId = fy.id;
    const voucherDate = new Date(`${toDateKey(data.voucherDate)}T00:00:00.000Z`);
    const drAccountId = Number(data.drAccountId);
    const crAccountId = Number(data.crAccountId);
    const amount = round2(Number(data.amount) || 0);
    const outstandingBillId = data.outstandingBillId ? Number(data.outstandingBillId) : null;

    // CB-02: INR → rate 1; USD needs a real rate (no silent fallback)
    const transactionCurrency: 'INR' | 'USD' = data.transactionCurrency === 'USD' ? 'USD' : 'INR';
    const isUsd = transactionCurrency === 'USD';
    const exchangeRate = isUsd ? Number(data.exchangeRate) : 1;
    if (isUsd && !(exchangeRate > 0)) {
      throw new BadRequestException('Enter the exchange rate (₹ per $) for a USD voucher');
    }
    const toBase = (v: number) => round2(v * exchangeRate);

    if (!drAccountId || !crAccountId) {
      throw new BadRequestException('Debit and Credit accounts must be selected');
    }
    if (drAccountId === crAccountId) {
      throw new BadRequestException('Debit and Credit accounts cannot be the same');
    }
    if (amount <= 0) {
      throw new BadRequestException('Voucher amount must be greater than zero');
    }

    // JV-01: tax amounts (transaction currency). Prefer the amounts typed on the
    // form; fall back to % of the base amount.
    const taxAmt = (amtKey: string, pctKey: string) => {
      const amt = Number(data[amtKey]);
      if (data[amtKey] !== undefined && data[amtKey] !== null && data[amtKey] !== '' && !isNaN(amt)) return round2(amt);
      return round2(amount * ((Number(data[pctKey]) || 0) / 100));
    };
    const cgstAmount = taxAmt('cgstAmount', 'cgst');
    const sgstAmount = taxAmt('sgstAmount', 'sgst');
    const igstAmount = taxAmt('igstAmount', 'igst');
    const tdsAmount = taxAmt('tdsAmount', 'tds');
    if ([cgstAmount, sgstAmount, igstAmount, tdsAmount].some((v) => v < 0)) {
      throw new BadRequestException('GST and TDS amounts cannot be negative');
    }
    const gstTotal = round2(cgstAmount + sgstAmount + igstAmount);
    if (tdsAmount > amount + gstTotal) {
      throw new BadRequestException('TDS cannot be more than the voucher amount');
    }

    // Direction: when the credit account is an income ledger (e.g. Dr Party /
    // Cr Commission Income) the GST is output tax and TDS is deducted by the
    // other side (TDS Receivable). Otherwise (e.g. Dr Rent / Cr Party) GST is
    // input credit and TDS is payable by us.
    const crAccount = await this.prisma.account.findFirst({
      where: { id: crAccountId, companyId },
      include: { accountGroup: true },
    });
    const crGroupText = `${crAccount?.accountGroup?.nature || ''} ${crAccount?.accountGroup?.groupName || ''}`.toLowerCase();
    const isOutward = crGroupText.includes('income') || crGroupText.includes('sales') || crGroupText.includes('revenue');

    const taxLedger = async (def: { name: string; group: string }) =>
      getOrCreateDefaultAccount(this.prisma, companyId, def.name, def.group);
    const cgstLedgerId = cgstAmount > 0 ? await taxLedger(CGST_LEDGER) : null;
    const sgstLedgerId = sgstAmount > 0 ? await taxLedger(SGST_LEDGER) : null;
    const igstLedgerId = igstAmount > 0 ? await taxLedger(IGST_LEDGER) : null;
    const tdsLedgerId = tdsAmount > 0 ? await taxLedger(isOutward ? TDS_RECEIVABLE_LEDGER : TDS_PAYABLE_LEDGER) : null;

    // Lines in transaction currency: [accountId, Dr/Cr, amount, narration, isBillLine]
    type JvLine = { accountId: number; dc: DebitCreditType; amt: number; narration: string; billLine?: boolean };
    const netParty = round2(amount + gstTotal - tdsAmount);
    const lines: JvLine[] = [];
    if (!isOutward) {
      lines.push({ accountId: drAccountId, dc: DebitCreditType.DEBIT, amt: amount, narration: 'JV Debit Entry' });
      if (cgstLedgerId) lines.push({ accountId: cgstLedgerId, dc: DebitCreditType.DEBIT, amt: cgstAmount, narration: 'JV CGST (input)' });
      if (sgstLedgerId) lines.push({ accountId: sgstLedgerId, dc: DebitCreditType.DEBIT, amt: sgstAmount, narration: 'JV SGST (input)' });
      if (igstLedgerId) lines.push({ accountId: igstLedgerId, dc: DebitCreditType.DEBIT, amt: igstAmount, narration: 'JV IGST (input)' });
      lines.push({ accountId: crAccountId, dc: DebitCreditType.CREDIT, amt: netParty, narration: 'JV Credit Entry', billLine: true });
      if (tdsLedgerId) lines.push({ accountId: tdsLedgerId, dc: DebitCreditType.CREDIT, amt: tdsAmount, narration: 'JV TDS deducted (payable)' });
    } else {
      lines.push({ accountId: drAccountId, dc: DebitCreditType.DEBIT, amt: netParty, narration: 'JV Debit Entry' });
      if (tdsLedgerId) lines.push({ accountId: tdsLedgerId, dc: DebitCreditType.DEBIT, amt: tdsAmount, narration: 'JV TDS deducted by party (receivable)' });
      lines.push({ accountId: crAccountId, dc: DebitCreditType.CREDIT, amt: amount, narration: 'JV Credit Entry', billLine: true });
      if (cgstLedgerId) lines.push({ accountId: cgstLedgerId, dc: DebitCreditType.CREDIT, amt: cgstAmount, narration: 'JV CGST (output)' });
      if (sgstLedgerId) lines.push({ accountId: sgstLedgerId, dc: DebitCreditType.CREDIT, amt: sgstAmount, narration: 'JV SGST (output)' });
      if (igstLedgerId) lines.push({ accountId: igstLedgerId, dc: DebitCreditType.CREDIT, amt: igstAmount, narration: 'JV IGST (output)' });
    }
    const baseLines = lines.filter((l) => l.amt > 0).map((l) => ({ ...l, base: toBase(l.amt) }));
    // Keep the INR totals exactly balanced after rounding (difference goes to the first line of the larger side)
    const drBase = round2(baseLines.filter((l) => l.dc === DebitCreditType.DEBIT).reduce((s, l) => s + l.base, 0));
    const crBase = round2(baseLines.filter((l) => l.dc === DebitCreditType.CREDIT).reduce((s, l) => s + l.base, 0));
    if (drBase !== crBase) {
      const party = baseLines.find((l) => l.accountId === (isOutward ? drAccountId : crAccountId));
      if (party) party.base = round2(party.base + (isOutward ? crBase - drBase : drBase - crBase));
    }
    const voucherTotalBase = round2(baseLines.filter((l) => l.dc === DebitCreditType.DEBIT).reduce((s, l) => s + l.base, 0));

    // Serialize tax adjustments and remarks into narration
    const narrationJson = JSON.stringify({
      remark1: data.remark1 || '',
      remark2: data.remark2 || '',
      remark3: data.remark3 || '',
      sgst: Number(data.sgst) || 0,
      cgst: Number(data.cgst) || 0,
      igst: Number(data.igst) || 0,
      tds: Number(data.tds) || 0,
      baseAmount: amount,
      sgstAmount,
      cgstAmount,
      igstAmount,
      tdsAmount,
      netAmount: netParty,
      taxDirection: isOutward ? 'OUTPUT' : 'INPUT',
      outstandingBillId
    });

    const isManual = data.isManualBillNumber === true;
    const voucherNumber = isManual && data.billNumber
      ? String(data.billNumber)
      : await this.generateVoucherNumber(companyId, financialYearId, voucherDate);

    return this.prisma.$transaction(async (tx) => {
      let realOutstandingBillId: number | null = null;
      let referenceBillNo: string | null = null;
      if (outstandingBillId) {
        const billExists = await tx.outstandingBill.findUnique({
          where: { id: outstandingBillId }
        });
        if (billExists) {
          realOutstandingBillId = outstandingBillId;
          referenceBillNo = billExists.billNumber;
        }
      }

      // Create Voucher Header & Lines
      const voucher = await tx.journalVoucher.create({
        data: {
          companyId,
          financialYearId,
          journalType: JournalType.GENERAL,
          voucherNumber,
          voucherDate,
          status: VoucherStatus.POSTED,
          transactionCurrency,
          exchangeRate,
          totalDebit: voucherTotalBase,
          totalCredit: voucherTotalBase,
          referenceId: referenceBillNo,
          narration: narrationJson,
          lines: {
            create: baseLines.map((l, idx) => ({
              rowNumber: idx + 1,
              accountId: l.accountId,
              debitCreditType: l.dc,
              amount: l.base,
              amountAlt: isUsd ? l.amt : undefined,
              narration: l.narration,
              outstandingBillId: l.billLine ? (realOutstandingBillId || undefined) : undefined,
            })),
          }
        },
        include: { lines: true }
      });

      // Post General Ledger Entries (Double-Entry Posting), incl. JV-01 GST / TDS lines
      for (const l of baseLines) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: l.accountId,
            voucherDate,
            debitCreditType: l.dc,
            amount: l.base,
            originalCurrency: transactionCurrency,
            originalAmount: l.amt,
            exchangeRate,
            sourceVoucherType: 'JOURNAL_VOUCHER',
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucherNumber,
            narration: `${l.narration} ${voucherNumber}`,
          }
        });
      }

      // 3. Bill Settlement / Kasar Discount Allocation logic
      if (outstandingBillId) {
        const bill = await tx.outstandingBill.findUnique({
          where: { id: outstandingBillId }
        });

        if (bill) {
          const currentOutstanding = Number(bill.outstandingAmount);
          const currentAllocated = Number(bill.allocatedAmount);
          const settleAmt = Math.min(amount, currentOutstanding);
          const nextOutstanding = Math.max(0, currentOutstanding - settleAmt);
          const nextAllocated = currentAllocated + settleAmt;
          const newStatus = nextOutstanding <= 0 ? 'PAID' : 'PARTIAL';

          // Update OutstandingBill table
          await tx.outstandingBill.update({
            where: { id: outstandingBillId },
            data: {
              allocatedAmount: nextAllocated,
              outstandingAmount: nextOutstanding,
              status: newStatus as any
            }
          });

          // Sync underlying Sale or Purchase Invoice table
          if (bill.sourceVoucherType === VoucherType.SALE_INVOICE) {
            await tx.saleInvoice.update({
              where: { id: bill.sourceVoucherId },
              data: {
                outstandingAmount: nextOutstanding,
                paymentStatus: newStatus as any
              }
            });
          } else if (bill.sourceVoucherType === VoucherType.PURCHASE_INVOICE) {
            await tx.purchaseInvoice.update({
              where: { id: bill.sourceVoucherId },
              data: {
                outstandingAmount: nextOutstanding,
                paymentStatus: newStatus as any
              }
            });
          }
        } else {
          // Direct Invoice Fallback Update
          const saleInv = await tx.saleInvoice.findUnique({ where: { id: outstandingBillId } });
          if (saleInv) {
            const currentOutstanding = Number(saleInv.outstandingAmount);
            const settleAmt = Math.min(amount, currentOutstanding);
            const nextOutstanding = Math.max(0, currentOutstanding - settleAmt);
            const newStatus = nextOutstanding <= 0 ? 'PAID' : 'PARTIAL';

            await tx.saleInvoice.update({
              where: { id: outstandingBillId },
              data: {
                outstandingAmount: nextOutstanding,
                paymentStatus: newStatus as any
              }
            });
          } else {
            const purInv = await tx.purchaseInvoice.findUnique({ where: { id: outstandingBillId } });
            if (purInv) {
              const currentOutstanding = Number(purInv.outstandingAmount);
              const settleAmt = Math.min(amount, currentOutstanding);
              const nextOutstanding = Math.max(0, currentOutstanding - settleAmt);
              const newStatus = nextOutstanding <= 0 ? 'PAID' : 'PARTIAL';

              await tx.purchaseInvoice.update({
                where: { id: outstandingBillId },
                data: {
                  outstandingAmount: nextOutstanding,
                  paymentStatus: newStatus as any
                }
              });
            }
          }
        }
      }

      return voucher;
    });
  }

  /**
   * Delete a Journal Voucher and reverse GL & Bill allocations
   */
  async delete(id: number, companyId: number) {
    // FY-02: cannot delete a voucher dated in a closed / locked period
    await assertExistingVoucherOpen(this.prisma, companyId, 'journal', id);
    const voucher = await this.prisma.journalVoucher.findFirst({
      where: { id, companyId, isDeleted: false },
      include: { lines: true }
    });
    if (!voucher) throw new BadRequestException('Journal Voucher not found');

    return this.prisma.$transaction(async (tx) => {
      // 1. Reverse Bill Allocation if present
      for (const line of voucher.lines) {
        if (line.outstandingBillId) {
          const bill = await tx.outstandingBill.findUnique({
            where: { id: line.outstandingBillId }
          });

          if (bill) {
            const lineAmt = Number(line.amount);
            const currentAllocated = Number(bill.allocatedAmount);
            const currentOutstanding = Number(bill.outstandingAmount);
            const nextAllocated = Math.max(0, currentAllocated - lineAmt);
            const nextOutstanding = Math.min(Number(bill.originalAmount), currentOutstanding + lineAmt);
            const newStatus = nextOutstanding >= Number(bill.originalAmount) ? 'UNPAID' : 'PARTIAL';

            await tx.outstandingBill.update({
              where: { id: line.outstandingBillId },
              data: {
                allocatedAmount: nextAllocated,
                outstandingAmount: nextOutstanding,
                status: newStatus as any
              }
            });

            if (bill.sourceVoucherType === VoucherType.SALE_INVOICE) {
              await tx.saleInvoice.update({
                where: { id: bill.sourceVoucherId },
                data: {
                  outstandingAmount: nextOutstanding,
                  // newStatus is a PaymentStatus (UNPAID/PARTIAL); the invoice's
                  // `status` column is InvoiceStatus (SAVED/APPROVED/...). Writing
                  // it there throws "Data truncated" under strict SQL mode and
                  // never restores the real payment status. Matches create().
                  paymentStatus: newStatus as any
                }
              });
            } else if (bill.sourceVoucherType === VoucherType.PURCHASE_INVOICE) {
              await tx.purchaseInvoice.update({
                where: { id: bill.sourceVoucherId },
                data: {
                  outstandingAmount: nextOutstanding,
                  // newStatus is a PaymentStatus (UNPAID/PARTIAL); the invoice's
                  // `status` column is InvoiceStatus (SAVED/APPROVED/...). Writing
                  // it there throws "Data truncated" under strict SQL mode and
                  // never restores the real payment status. Matches create().
                  paymentStatus: newStatus as any
                }
              });
            }
          }
        }
      }

      // 2. Delete GL entries
      await tx.generalLedgerEntry.deleteMany({
        where: {
          companyId,
          sourceVoucherType: 'JOURNAL_VOUCHER',
          sourceVoucherId: id
        }
      });

      // 3. Soft delete voucher
      await tx.journalVoucher.update({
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
