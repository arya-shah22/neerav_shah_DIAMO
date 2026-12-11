// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Job Book Service (Stage 8 / Phase 7)
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { JobType, VoucherStatus, StockStatus } from '@prisma/client';
import { formatVoucherNumber, nextVoucherSequenceNumber } from '../../utils/voucher-number-formatter';
import { getOrCreateDefaultAccount } from '../../utils/default-account-helper';
import { assertDateOpenForPosting, assertExistingVoucherOpen } from '../../utils/fy-guard';

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Readable names for the job-work service types (prints must not show raw enum values). */
export const JOB_SERVICE_LABELS: Record<string, string> = {
  MAKEABLE_TO_POLISH: 'Makeable to Polish',
  ROUGH_TO_4P: 'Rough to 4P',
  ROUGH_TO_POLISH: 'Rough to Polish',
  DIAMOND_CONVERSION: 'Diamond Conversion',
};

const PARTY_PRINT_SELECT = {
  id: true, accountName: true, city: true, stateCode: true, gstinNumber: true,
  addressLine1: true, addressLine2: true, mobile: true,
} as const;

@Injectable()
export class JobService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  /**
   * Job-work income / expense ledgers. Re-uses an existing head (the seeded
   * "Job Work Expense", or one created earlier) instead of creating a second
   * group + ledger for the same head (JW-04). New heads go under the standard
   * Direct Income / Direct Expenses groups.
   */
  private async resolveJobLedger(companyId: number, kind: 'INCOME' | 'EXPENSE'): Promise<number> {
    const names = kind === 'INCOME'
      ? ['Job Work Income', 'Job Processing Income']
      : ['Job Work Expense', 'Job Processing Expense'];
    const existing = await this.prisma.account.findFirst({
      where: { companyId, isDeleted: false, accountName: { in: names } },
      orderBy: { id: 'asc' },
      select: { id: true, accountName: true },
    });
    if (existing) {
      // Prefer the standard name when both exist
      if (existing.accountName !== names[0]) {
        const preferred = await this.prisma.account.findFirst({
          where: { companyId, isDeleted: false, accountName: names[0] },
          select: { id: true },
        });
        if (preferred) return preferred.id;
      }
      return existing.id;
    }
    return getOrCreateDefaultAccount(
      this.prisma,
      companyId,
      names[0],
      kind === 'INCOME' ? 'Direct Income' : 'Direct Expenses',
    );
  }

  /** Resolve the financial year from the request, else the company's active year. */
  private async resolveFinancialYearId(companyId: number, raw: unknown): Promise<number> {
    const requested = Number(raw);
    if (requested > 0) return requested;
    const fy = await this.prisma.financialYear.findFirst({ where: { companyId, isActive: true } });
    if (!fy) throw new BadRequestException('No active financial year found. Select a financial year first.');
    return fy.id;
  }

  /**
   * List all job vouchers by type
   */
  async list(companyId: number, type: JobType) {
    return this.prisma.jobVoucher.findMany({
      where: { companyId, jobType: type, isDeleted: false },
      orderBy: [
        { voucherDate: 'desc' },
        { id: 'desc' }
      ],
      include: {
        party: { select: PARTY_PRINT_SELECT },
        subcontractorParty: { select: PARTY_PRINT_SELECT },
        items: {
          include: { quality: true }
        },
        additionalCharges: true,
      }
    });
  }

  /**
   * Fetch unique job voucher details
   */
  async get(id: number, companyId: number) {
    const voucher = await this.prisma.jobVoucher.findFirst({
      where: { id, companyId, isDeleted: false },
      include: {
        party: true,
        subcontractorParty: true,
        items: {
          include: {
            quality: true,
            jobVoucher: { select: { voucherNumber: true } }
          }
        },
        costEntries: {
          include: { stockPacket: true }
        },
        additionalCharges: true,
      }
    });

    if (!voucher) throw new BadRequestException('Job voucher not found');
    return voucher;
  }



  /**
   * Generates a sequential voucher number for job vouchers
   */
  private async generateVoucherNumber(companyId: number, financialYearId: number, type: JobType, date: Date = new Date()): Promise<string> {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });

    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const dbVoucherType = type === JobType.JOB_INCOME ? 'JOB_INCOME' : 'JOB_EXPENSE';

    const config = await this.prisma.voucherNumberConfig.upsert({
      where: {
        companyId_financialYearId_voucherType: {
          companyId,
          financialYearId,
          voucherType: dbVoucherType as any,
        },
      },
      update: {},
      create: {
        companyId,
        financialYearId,
        voucherType: dbVoucherType as any,
        method: 'AUTOMATIC',
        prefix: dbVoucherType === 'JOB_INCOME' ? 'JW' : 'JWE',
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

    const nextNum = await nextVoucherSequenceNumber(this.prisma, companyId, financialYearId, dbVoucherType as any);

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    const typeCode = 'JW';

    return formatVoucherNumber(nextNum, config, yearSuffix, typeCode, company.companyCode, date);
  }

  async previewVoucherNumber(companyId: number, financialYearId?: number, type: JobType = JobType.JOB_INCOME, date: Date = new Date()): Promise<string> {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    let fy = financialYearId
      ? await this.prisma.financialYear.findUnique({ where: { id: financialYearId } })
      : await this.prisma.financialYear.findFirst({ where: { companyId, isActive: true } });

    if (!fy) {
      fy = await this.prisma.financialYear.findFirst({ where: { companyId }, orderBy: { fromDate: 'desc' } });
    }

    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const dbVoucherType = type === JobType.JOB_INCOME ? 'JOB_INCOME' : 'JOB_EXPENSE';

    const config = await this.prisma.voucherNumberConfig.upsert({
      where: {
        companyId_financialYearId_voucherType: {
          companyId,
          financialYearId: fy.id,
          voucherType: dbVoucherType as any,
        },
      },
      update: {},
      create: {
        companyId,
        financialYearId: fy.id,
        voucherType: dbVoucherType as any,
        method: 'AUTOMATIC',
        prefix: dbVoucherType === 'JOB_INCOME' ? 'JW' : 'JWE',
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
      where: { companyId, financialYearId: fy.id, voucherType: dbVoucherType as any },
    });

    const nextNum = (sequence?.currentNumber || 0) + 1;

    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;

    const typeCode = 'JW';

    return formatVoucherNumber(nextNum, config, yearSuffix, typeCode, company.companyCode, date);
  }

  /**
   * Creates a job voucher (Income/Expense), logs cost capitalization, and posts double-entry GL ledgers
   */
  async create(companyId: number, data: Record<string, any>) {
    data.financialYearId = (await assertDateOpenForPosting(this.prisma, companyId, data.voucherDate)).id; // FY-01/FY-02
    const financialYearId = Number(data.financialYearId);
    const jobType = data.jobType as JobType;
    const partyId = Number(data.partyId);
    const voucherDate = new Date(data.voucherDate);
    const billNumberInput = data.billNumber?.trim();

    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const party = await this.prisma.account.findUnique({ where: { id: partyId } });
    if (!company || !party) throw new BadRequestException('Company or Party not found');

    const isManual = data.isManualBillNumber === true;
    const voucherNumber = isManual && data.billNumber
      ? String(data.billNumber)
      : await this.generateVoucherNumber(companyId, financialYearId, jobType, voucherDate);
    const billNumber = billNumberInput || voucherNumber;

    // Accounts for double entry GL postings
    const baseLedgerId = await this.resolveJobLedger(companyId, jobType === JobType.JOB_INCOME ? 'INCOME' : 'EXPENSE');

    return this.prisma.$transaction(async (tx) => {
      const itemsList = Array.isArray(data.items) ? data.items : [];
      let totalCarats = 0;
      let totalAmount = 0;

      const parsedItems: any[] = [];

      for (let i = 0; i < itemsList.length; i++) {
        const item = itemsList[i];
        const qualityId = Number(item.qualityId);
        const carats = Number(item.carats) || 0;
        const pieces = Number(item.pieces) || 1;
        const rate = Number(item.rate) || 0;
        const amount = carats * rate;

        totalCarats += carats;
        totalAmount += amount;

        parsedItems.push({
          rowNumber: i + 1,
          qualityId,
          carats,
          pieces,
          rate,
          amount,
          stockPacketId: item.stockPacketId ? Number(item.stockPacketId) : null,
          remarks: item.remarks || null,
        });
      }

      // Create Voucher
      const voucher = await tx.jobVoucher.create({
        data: {
          companyId,
          financialYearId,
          jobType,
          voucherNumber,
          billNumber,
          voucherDate,
          status: VoucherStatus.POSTED,
          partyId,
          totalCarats,
          totalAmount,
          narration: data.narration || null,
          items: {
            create: parsedItems.map(it => ({
              rowNumber: it.rowNumber,
              qualityId: it.qualityId,
              carats: it.carats,
              pieces: it.pieces,
              rate: it.rate,
              amount: it.amount,
              stockPacketId: it.stockPacketId,
              remarks: it.remarks,
            }))
          }
        },
        include: { items: true }
      });

      // Capitalize processing cost and create cost entries
      for (const item of voucher.items) {
        if (item.stockPacketId) {
          const packet = await tx.stockPacket.findUnique({ where: { id: item.stockPacketId } });
          if (packet) {
            // Create cost entry
            await tx.jobCostEntry.create({
              data: {
                jobVoucherId: voucher.id,
                stockPacketId: item.stockPacketId,
                costType: jobType === JobType.JOB_INCOME ? 'OUTWARD_JOB' : 'LABOUR_CHARGES',
                amount: item.amount,
                remarks: `Capitalized on Job ${voucherNumber}`,
              }
            });

            // Adjust Packet Cost Basis
            const currentTotalCost = Number(packet.totalCost) || 0;
            const itemAmount = Number(item.amount) || 0;
            const newTotalCost = jobType === JobType.JOB_EXPENSE 
              ? currentTotalCost + itemAmount 
              : currentTotalCost; // Outward processing does not capitalize onto raw inventory cost basis

            const newCaratRate = Number(packet.caratWeight) > 0 
              ? newTotalCost / Number(packet.caratWeight) 
              : Number(packet.costPerCarat);

            await tx.stockPacket.update({
              where: { id: packet.id },
              data: {
                totalCost: newTotalCost,
                costPerCarat: newCaratRate,
              }
            });

            // Revert packet status back to AVAILABLE if it was on JOB_WORK
            if (packet.currentStatus === StockStatus.JOB_WORK) {
              await tx.stockPacket.update({
                where: { id: packet.id },
                data: { currentStatus: StockStatus.AVAILABLE }
              });

              await tx.stockMovement.create({
                data: {
                  stockPacketId: packet.id,
                  movementDate: new Date(),
                  movementType: 'CORRECTION',
                  previousStatus: StockStatus.JOB_WORK,
                  newStatus: StockStatus.AVAILABLE,
                  carats: Number(packet.caratWeight),
                  pieces: packet.pieceCount,
                  remarks: `Finished and received on Job ${voucherNumber}`,
                }
              });
            }
          }
        }
      }

      // Ledger Postings (Double-Entry GL Posting)
      const debitCreditBase = jobType === JobType.JOB_INCOME ? 'CREDIT' : 'DEBIT';
      const debitCreditParty = jobType === JobType.JOB_INCOME ? 'DEBIT' : 'CREDIT';

      // 1. Post Base Cost
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: baseLedgerId,
          voucherDate,
          debitCreditType: debitCreditBase,
          amount: totalAmount,
          sourceVoucherType: jobType as any,
          sourceVoucherId: voucher.id,
          sourceBillNumber: billNumber,
          narration: `Job processing cost for ${voucherNumber}`,
        }
      });

      // 2. Post Party Outstanding Account
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: partyId,
          voucherDate,
          debitCreditType: debitCreditParty,
          amount: totalAmount,
          sourceVoucherType: jobType as any,
          sourceVoucherId: voucher.id,
          sourceBillNumber: billNumber,
          narration: `Job processing invoice reference: ${billNumber}`,
        }
      });

      return voucher;
    });
  }

  /**
   * Delete a job voucher (removes GL postings, reverts cost capitalization values)
   */
  async delete(id: number, companyId: number) {
    await assertExistingVoucherOpen(this.prisma, companyId, 'job', id); // FY-02
    const voucher = await this.prisma.jobVoucher.findFirst({
      where: { id, companyId, isDeleted: false },
      include: { items: true, costEntries: true }
    });

    if (!voucher) throw new BadRequestException('Job voucher not found');

    return this.prisma.$transaction(async (tx) => {
      // 1. Revert Stock Packet Cost values
      for (const entry of voucher.costEntries) {
        const packet = await tx.stockPacket.findUnique({ where: { id: entry.stockPacketId } });
        if (packet) {
          const currentTotalCost = Number(packet.totalCost) || 0;
          const entryAmount = Number(entry.amount) || 0;
          const newTotalCost = voucher.jobType === JobType.JOB_EXPENSE 
            ? Math.max(0, currentTotalCost - entryAmount) 
            : currentTotalCost;

          const newCaratRate = Number(packet.caratWeight) > 0 
            ? newTotalCost / Number(packet.caratWeight) 
            : Number(packet.costPerCarat);

          await tx.stockPacket.update({
            where: { id: packet.id },
            data: {
              totalCost: newTotalCost,
              costPerCarat: newCaratRate,
            }
          });
        }
      }

      // 2. Delete Job Cost Entries
      await tx.jobCostEntry.deleteMany({ where: { jobVoucherId: id } });

      // 3. Delete General Ledger Entries
      await tx.generalLedgerEntry.deleteMany({
        where: {
          companyId,
          sourceVoucherType: voucher.jobType as any,
          sourceVoucherId: id
        }
      });

      // 4. Mark Voucher as deleted
      await tx.jobVoucher.update({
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
   * Create Stage 1 Unified Job Work Ticket (Inward Rough Received & Issued to Subcontractor)
   */
  async createUnifiedJobWork(companyId: number, data: Record<string, any>) {
    data.financialYearId = (await assertDateOpenForPosting(this.prisma, companyId, data.voucherDate || new Date())).id; // FY-01/FY-02
    const financialYearId = await this.resolveFinancialYearId(companyId, data.financialYearId);
    const partyId = Number(data.partyId || data.customerId);
    const subcontractorPartyId = Number(data.subcontractorPartyId || data.subcontractorId) || null;
    const voucherDate = data.voucherDate ? new Date(data.voucherDate) : new Date();
    const serviceType = data.serviceType || 'DIAMOND_CONVERSION';

    const inwardRoughCarats = Number(data.inwardRoughCarats) || 0;
    const inwardPieceCount = Number(data.inwardPieceCount) || 1;
    const clientBilledRate = Number(data.clientBilledRate) || 0;
    const contractorExpenseRate = Number(data.contractorExpenseRate) || 0;
    const gstRate = Number(data.gstRate) || 0;

    if (!partyId) throw new BadRequestException('Customer / party is required');
    if (!subcontractorPartyId) throw new BadRequestException('Subcontractor is required');
    if (inwardRoughCarats <= 0) throw new BadRequestException('Inward carats must be greater than 0');
    if (clientBilledRate <= 0) throw new BadRequestException('Client billed rate must be greater than 0');

    const transactionCurrency = (data.transactionCurrency === 'USD' ? 'USD' : 'INR') as 'INR' | 'USD';
    const exchangeRate = Number(data.exchangeRate) > 0 ? Number(data.exchangeRate) : 0;
    if (transactionCurrency === 'USD' && !exchangeRate) {
      throw new BadRequestException('Exchange rate is required for a USD job-work ticket');
    }

    const clientBilledTotal = round2(inwardRoughCarats * clientBilledRate);
    const contractorExpenseTotal = round2(inwardRoughCarats * contractorExpenseRate);
    const totalAmountAlt = transactionCurrency === 'USD'
      ? round2(clientBilledTotal * exchangeRate)
      : (exchangeRate > 1 ? round2(clientBilledTotal / exchangeRate) : 0);

    const manualNumber = data.isManualBillNumber === true && data.billNumber ? String(data.billNumber).trim() : '';
    const voucherNumber = manualNumber
      || await this.generateVoucherNumber(companyId, financialYearId, JobType.JOB_INCOME, voucherDate);

    return this.prisma.jobVoucher.create({
      data: {
        companyId,
        financialYearId,
        jobType: JobType.JOB_INCOME,
        voucherNumber,
        billNumber: voucherNumber,
        voucherDate,
        status: VoucherStatus.DRAFT,
        partyId,
        subcontractorPartyId,
        serviceType,
        inwardRoughCarats,
        inwardPieceCount,
        clientBilledRate,
        contractorExpenseRate,
        contractorExpenseTotal,
        contractorTdsApplicable: Boolean(data.contractorTdsApplicable),
        contractorTdsSection: data.contractorTdsSection || '194C',
        contractorTdsRate: Number(data.contractorTdsRate) || 0,
        contractorTdsAmount: Number(data.contractorTdsAmount) || 0,
        gstRate,
        transactionCurrency: transactionCurrency as any,
        exchangeRate: exchangeRate || 1,
        totalAmountAlt,
        totalCarats: inwardRoughCarats,
        totalAmount: clientBilledTotal,
        narration: data.narration || `Jobwork Issue: ${JOB_SERVICE_LABELS[serviceType] || serviceType}`,
      },
    });
  }

  /**
   * Update Unified Job Work Ticket (Stage 1 or Stage 2 Completed)
   * If the ticket is completed/posted, this automatically updates:
   * - Job Voucher header, outward yield, taxes & round-off
   * - Itemized Additional Charges
   * - Balanced General Ledger entries (Re-posts Customer, Income, Taxes, Round Off, Expense & Subcontractor)
   * - Customer & Subcontractor Payment Due (Outstanding Bills)
   */
  async updateUnifiedJobWork(companyId: number, voucherId: number, data: Record<string, any>) {
    await assertExistingVoucherOpen(this.prisma, companyId, 'job', voucherId, data.voucherDate); // FY-02
    const voucher = await this.prisma.jobVoucher.findFirst({
      where: { id: voucherId, companyId, isDeleted: false },
      include: { party: true, subcontractorParty: true, additionalCharges: true },
    });
    if (!voucher) throw new BadRequestException('Jobwork ticket not found');

    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    if (!company) throw new BadRequestException('Company not found');

    const isPosted = voucher.status === VoucherStatus.POSTED;

    const partyId = Number(data.partyId || data.customerId || voucher.partyId);
    const subcontractorPartyId = data.subcontractorPartyId !== undefined
      ? (data.subcontractorPartyId ? Number(data.subcontractorPartyId) : null)
      : voucher.subcontractorPartyId;
    const voucherDate = data.voucherDate ? new Date(data.voucherDate) : voucher.voucherDate;
    const serviceType = data.serviceType || voucher.serviceType;

    const inwardRoughCarats = Number(data.inwardRoughCarats ?? voucher.inwardRoughCarats ?? 0);
    const inwardPieceCount = Number(data.inwardPieceCount ?? voucher.inwardPieceCount ?? 1);
    const clientBilledRate = Number(data.clientBilledRate ?? voucher.clientBilledRate ?? 0);
    const contractorExpenseRate = Number(data.contractorExpenseRate ?? voucher.contractorExpenseRate ?? 0);
    const gstRate = Number(data.gstRate ?? voucher.gstRate ?? 0);

    const transactionCurrency = (data.transactionCurrency || voucher.transactionCurrency || 'INR') as 'INR' | 'USD';
    const rawExchangeRate = Number(data.exchangeRate ?? voucher.exchangeRate) || 0;
    if (transactionCurrency === 'USD' && !(rawExchangeRate > 0)) {
      throw new BadRequestException('Exchange rate is required for a USD job-work ticket');
    }
    const exchangeRate = rawExchangeRate || 1;

    const clientBilledTotal = round2(inwardRoughCarats * clientBilledRate);
    const contractorExpenseTotal = round2(inwardRoughCarats * contractorExpenseRate);
    const totalAmountAlt = transactionCurrency === 'USD'
      ? round2(clientBilledTotal * exchangeRate)
      : (exchangeRate > 1 ? round2(clientBilledTotal / exchangeRate) : 0);
    const narration = data.narration !== undefined ? data.narration : voucher.narration;

    // ── CASE 1: Ticket is in DRAFT / IN_PROCESS (Stage 2 not yet billed) ──
    if (!isPosted) {
      return this.prisma.jobVoucher.update({
        where: { id: voucherId },
        data: {
          partyId,
          subcontractorPartyId,
          voucherDate,
          serviceType,
          inwardRoughCarats,
          inwardPieceCount,
          clientBilledRate,
          contractorExpenseRate,
          contractorExpenseTotal,
          gstRate,
          transactionCurrency: transactionCurrency as any,
          exchangeRate,
          totalAmountAlt,
          totalCarats: inwardRoughCarats,
          totalAmount: clientBilledTotal,
          narration,
        },
      });
    }

    // ── CASE 2: Ticket is POSTED / COMPLETED (Full Accounting & Payment Due Sync) ──
    const outwardPolishedCarats = Number(data.outwardPolishedCarats ?? voucher.outwardPolishedCarats ?? 0);
    const outwardPieceCount = Number(data.outwardPieceCount ?? voucher.outwardPieceCount ?? 1);

    // Parse Additional Charges
    const additionalCosts: Array<{
      target: 'CLIENT' | 'VENDOR' | 'BOTH';
      amount: number | string;
      remarks?: string;
      applyGst?: boolean;
      gstPct?: number | string;
    }> = Array.isArray(data.additionalCosts)
      ? data.additionalCosts
      : ((voucher as any).additionalCharges || []).map((c: any) => ({
          target: c.chargeTarget as any,
          amount: Number(c.amount),
          remarks: c.remarks || '',
          applyGst: c.applyGst,
          gstPct: Number(c.gstPct),
        }));

    const clientExtras = additionalCosts.filter(c => c.target === 'CLIENT' || c.target === 'BOTH');
    const vendorExtras = additionalCosts.filter(c => c.target === 'VENDOR' || c.target === 'BOTH');

    const additionalClientTotal = clientExtras.reduce((s: number, c: any) => s + Number(c.amount || 0), 0);
    const additionalVendorTotal = vendorExtras.reduce((s: number, c: any) => s + Number(c.amount || 0), 0);

    // GST Calculations
    const party = await this.prisma.account.findUnique({ where: { id: partyId } });
    // Place of supply: party's state; a party without a state code is treated as intra-state.
    const partyState = party?.stateCode || company.stateCode;
    const isSameState = !company.stateCode || company.stateCode === partyState;

    let mainGstAmount = 0;
    if (gstRate > 0) {
      mainGstAmount = (clientBilledTotal * gstRate) / 100;
    }

    let additionalGstAmount = 0;
    for (const charge of clientExtras) {
      if (charge.applyGst !== false) {
        const chargeGstPct = Number(charge.gstPct ?? gstRate);
        if (chargeGstPct > 0) {
          additionalGstAmount += (Number(charge.amount || 0) * chargeGstPct) / 100;
        }
      }
    }

    let additionalVendorGst = 0;
    for (const charge of vendorExtras) {
      if (charge.applyGst !== false) {
        const chargeGstPct = Number(charge.gstPct ?? gstRate);
        if (chargeGstPct > 0) {
          additionalVendorGst += (Number(charge.amount || 0) * chargeGstPct) / 100;
        }
      }
    }

    const totalGstAmount = mainGstAmount + additionalGstAmount;
    let cgst = 0;
    let sgst = 0;
    let igst = 0;

    if (totalGstAmount > 0) {
      if (isSameState) {
        cgst = Math.round((totalGstAmount / 2) * 100) / 100;
        sgst = Math.round((totalGstAmount / 2) * 100) / 100;
      } else {
        igst = Math.round(totalGstAmount * 100) / 100;
      }
    }

    const adjustedClientTotal = clientBilledTotal + additionalClientTotal;
    const rawNetClientTotal = adjustedClientTotal + cgst + sgst + igst;
    const netClientTotal = Math.round(rawNetClientTotal);
    const clientRoundOff = Math.round((netClientTotal - rawNetClientTotal) * 100) / 100;

    const rawContractorTotal = contractorExpenseTotal + additionalVendorTotal + additionalVendorGst;
    // Contractor TDS Calculation (Sec 194C)
    const contractorTdsApplicable = Boolean(data.contractorTdsApplicable ?? voucher.contractorTdsApplicable ?? false);
    const contractorTdsSection = data.contractorTdsSection || voucher.contractorTdsSection || '194C';
    const contractorTdsRate = data.contractorTdsRate !== undefined && data.contractorTdsRate !== ''
      ? Number(data.contractorTdsRate)
      : (voucher.contractorTdsRate !== null && voucher.contractorTdsRate !== undefined ? Number(voucher.contractorTdsRate) : 0);

    const contractorBaseTaxable = contractorExpenseTotal + additionalVendorTotal;
    let contractorTdsAmount = 0;
    if (contractorTdsApplicable) {
      if (data.contractorTdsAmount !== undefined && Number(data.contractorTdsAmount) > 0) {
        contractorTdsAmount = Math.round(Number(data.contractorTdsAmount) * 100) / 100;
      } else if (contractorTdsRate > 0) {
        contractorTdsAmount = Math.round(((contractorBaseTaxable * contractorTdsRate) / 100) * 100) / 100;
      }
    }

    const netContractorPayable = Math.round(rawContractorTotal - contractorTdsAmount);
    const vendorRoundOff = Math.round((netContractorPayable - (rawContractorTotal - contractorTdsAmount)) * 100) / 100;

    // Safety checks against previously allocated payments in Cash/Bank
    const existingCustBill = await this.prisma.outstandingBill.findFirst({
      where: {
        companyId,
        sourceVoucherId: voucherId,
        sourceVoucherType: 'JOB_INCOME' as any,
      },
    });
    if (existingCustBill) {
      const allocated = Number(existingCustBill.allocatedAmount || 0);
      if (netClientTotal < allocated) {
        throw new BadRequestException(
          `Cannot reduce client invoice total (${netClientTotal}) below the already received payment amount (${allocated}). Please adjust or reverse payment allocations first.`
        );
      }
    }

    const existingVendorBill = await this.prisma.outstandingBill.findFirst({
      where: {
        companyId,
        sourceVoucherId: voucherId,
        sourceVoucherType: 'JOB_EXPENSE' as any,
      },
    });
    if (existingVendorBill) {
      const allocated = Number(existingVendorBill.allocatedAmount || 0);
      if (netContractorPayable < allocated) {
        throw new BadRequestException(
          `Cannot reduce contractor payable total (${netContractorPayable}) below the already paid amount (${allocated}). Please adjust or reverse payment allocations first.`
        );
      }
    }

    // Ledger accounts
    const incomeLedgerId = await this.resolveJobLedger(companyId, 'INCOME');
    const expenseLedgerId = await this.resolveJobLedger(companyId, 'EXPENSE');
    const cgstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'CGST Input/Output', 'Duties & Taxes');
    const sgstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'SGST Input/Output', 'Duties & Taxes');
    const igstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'IGST Input/Output', 'Duties & Taxes');
    const roundOffLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'Round-off A/c', 'Indirect Expenses', 'EXPENSE');

    return this.prisma.$transaction(async (tx) => {
      // 1. Update Job Voucher Header & Details
      const updated = await tx.jobVoucher.update({
        where: { id: voucherId },
        data: {
          partyId,
          subcontractorPartyId,
          voucherDate,
          serviceType,
          inwardRoughCarats,
          inwardPieceCount,
          outwardPolishedCarats,
          outwardPieceCount,
          totalOutwardCarats: outwardPolishedCarats,
          totalOutwardPieces: outwardPieceCount,
          totalCarats: inwardRoughCarats,
          clientBilledRate,
          contractorExpenseRate,
          contractorExpenseTotal: netContractorPayable,
          contractorTdsApplicable,
          contractorTdsSection,
          contractorTdsRate,
          contractorTdsAmount,
          totalAmount: clientBilledTotal,
          totalAmountAlt,
          gstRate,
          transactionCurrency: transactionCurrency as any,
          exchangeRate,
          cgstAmount: cgst,
          sgstAmount: sgst,
          igstAmount: igst,
          roundOff: clientRoundOff,
          netAmount: netClientTotal,
          narration,
        },
      });

      // 2. Recreate Additional Charges
      await tx.jobAdditionalCharge.deleteMany({ where: { jobVoucherId: voucherId } });
      if (additionalCosts.length > 0) {
        for (const charge of additionalCosts) {
          const amt = Number(charge.amount);
          if (amt > 0) {
            await tx.jobAdditionalCharge.create({
              data: {
                jobVoucherId: voucherId,
                chargeTarget: charge.target,
                amount: amt,
                remarks: charge.remarks ? charge.remarks.trim() : null,
                applyGst: charge.applyGst !== false,
                gstPct: charge.applyGst !== false ? Number(charge.gstPct ?? gstRate) : 0,
              },
            });
          }
        }
      }

      // 3. Recreate 4-Way General Ledger Entries
      await tx.generalLedgerEntry.deleteMany({
        where: {
          companyId,
          sourceVoucherId: voucherId,
          sourceVoucherType: { in: ['JOB_INCOME', 'JOB_EXPENSE'] as any[] },
        },
      });

      const isUsd = transactionCurrency === 'USD';
      const mult = isUsd ? exchangeRate : 1.0;

      const glNetClientTotal = Math.round(netClientTotal * mult * 100) / 100;
      const glClientTotal = Math.round(adjustedClientTotal * mult * 100) / 100;
      const glCgst = Math.round(cgst * mult * 100) / 100;
      const glSgst = Math.round(sgst * mult * 100) / 100;
      const glIgst = Math.round(igst * mult * 100) / 100;

      // A. Customer Account (Party): Debit Customer Receivable
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: partyId,
          voucherDate,
          debitCreditType: 'DEBIT',
          amount: glNetClientTotal,
          originalCurrency: transactionCurrency,
          originalAmount: netClientTotal,
          exchangeRate,
          sourceVoucherType: 'JOB_INCOME' as any,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucher.billNumber,
          narration: `Jobwork Customer Invoice ${voucher.billNumber}${additionalClientTotal > 0 ? ` (incl. extra charges ₹${additionalClientTotal})` : ''}`,
        },
      });

      // B. Job Work Income Account: Credit Operating Revenue
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: incomeLedgerId,
          voucherDate,
          debitCreditType: 'CREDIT',
          amount: glClientTotal,
          originalCurrency: transactionCurrency,
          originalAmount: adjustedClientTotal,
          exchangeRate,
          sourceVoucherType: 'JOB_INCOME' as any,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucher.billNumber,
          narration: `Jobwork Revenue Billed for ${voucher.billNumber}${additionalClientTotal > 0 ? ` (incl. extra charges ₹${additionalClientTotal})` : ''}`,
        },
      });

      // GST Output Postings
      if (cgst > 0) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: cgstLedgerId,
            voucherDate,
            debitCreditType: 'CREDIT',
            amount: glCgst,
            originalCurrency: transactionCurrency,
            originalAmount: cgst,
            exchangeRate,
            sourceVoucherType: 'JOB_INCOME' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `CGST Output for ${voucher.billNumber}`,
          },
        });
      }
      if (sgst > 0) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: sgstLedgerId,
            voucherDate,
            debitCreditType: 'CREDIT',
            amount: glSgst,
            originalCurrency: transactionCurrency,
            originalAmount: sgst,
            exchangeRate,
            sourceVoucherType: 'JOB_INCOME' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `SGST Output for ${voucher.billNumber}`,
          },
        });
      }
      if (igst > 0) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: igstLedgerId,
            voucherDate,
            debitCreditType: 'CREDIT',
            amount: glIgst,
            originalCurrency: transactionCurrency,
            originalAmount: igst,
            exchangeRate,
            sourceVoucherType: 'JOB_INCOME' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `IGST Output for ${voucher.billNumber}`,
          },
        });
      }

      // Client Round Off Posting
      if (Math.abs(clientRoundOff) > 0.001) {
        const glRoundOff = Math.round(clientRoundOff * mult * 100) / 100;
        const roundOffDc = clientRoundOff < 0 ? 'DEBIT' : 'CREDIT';
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: roundOffLedgerId,
            voucherDate,
            debitCreditType: roundOffDc,
            amount: Math.abs(glRoundOff),
            originalCurrency: transactionCurrency,
            originalAmount: Math.abs(clientRoundOff),
            exchangeRate,
            sourceVoucherType: 'JOB_INCOME' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `Round Off for ${voucher.billNumber}`,
          },
        });
      }

      // C. Job Work Expense Account: Debit Operating Expense (cost only; the
      //    subcontractor's GST on extras is input tax credit, posted below)
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: expenseLedgerId,
          voucherDate,
          debitCreditType: 'DEBIT',
          amount: Math.round((rawContractorTotal - additionalVendorGst) * mult * 100) / 100,
          originalCurrency: transactionCurrency,
          originalAmount: Math.round((rawContractorTotal - additionalVendorGst) * 100) / 100,
          exchangeRate,
          sourceVoucherType: 'JOB_EXPENSE' as any,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucher.billNumber,
          narration: `Jobwork Contractor Cost for ${voucher.billNumber}${additionalVendorTotal > 0 ? ` (incl. extra charges ₹${additionalVendorTotal})` : ''}`,
        },
      });

      const vendorParty = subcontractorPartyId
        ? await tx.account.findUnique({ where: { id: subcontractorPartyId }, select: { stateCode: true } })
        : null;
      await this.postVendorInputGst(tx, {
        companyId,
        voucherId: voucher.id,
        billNumber: voucher.billNumber,
        voucherDate,
        currency: transactionCurrency,
        exchangeRate,
        mult,
        vendorGst: additionalVendorGst,
        vendorSameState: !company?.stateCode || (vendorParty?.stateCode || company.stateCode) === company.stateCode,
        ledgers: { cgst: cgstLedgerId, sgst: sgstLedgerId, igst: igstLedgerId },
      });

      // D. Subcontractor Account: Credit Subcontractor Payable (net of TDS)
      if (subcontractorPartyId) {
        const glNetContractorPayable = Math.round(netContractorPayable * mult * 100) / 100;
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: subcontractorPartyId,
            voucherDate,
            debitCreditType: 'CREDIT',
            amount: glNetContractorPayable,
            originalCurrency: transactionCurrency,
            originalAmount: netContractorPayable,
            exchangeRate,
            sourceVoucherType: 'JOB_EXPENSE' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `Jobwork Contractor Payable for ${voucher.billNumber}${contractorTdsAmount > 0 ? ` (net of TDS ₹${contractorTdsAmount})` : ''}`,
          },
        });

        // E. TDS Payable - Sec 194C
        if (contractorTdsAmount > 0) {
          const tdsAccountName = `TDS Payable - Sec ${contractorTdsSection}`;
          const tdsLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, tdsAccountName, 'Duties & Taxes', 'LIABILITY');
          const glTds = Math.round(contractorTdsAmount * mult * 100) / 100;
          await tx.generalLedgerEntry.create({
            data: {
              companyId,
              accountId: tdsLedgerId,
              voucherDate,
              debitCreditType: 'CREDIT',
              amount: glTds,
              originalCurrency: transactionCurrency,
              originalAmount: contractorTdsAmount,
              exchangeRate,
              sourceVoucherType: 'JOB_EXPENSE' as any,
              sourceVoucherId: voucher.id,
              sourceBillNumber: voucher.billNumber,
              narration: `TDS Sec ${contractorTdsSection} on Jobwork for ${voucher.billNumber}`,
            },
          });
        }

        // Vendor Round Off Posting
        if (Math.abs(vendorRoundOff) > 0.001) {
          const glVendorRoundOff = Math.round(vendorRoundOff * mult * 100) / 100;
          const roundOffDc = vendorRoundOff < 0 ? 'CREDIT' : 'DEBIT';
          await tx.generalLedgerEntry.create({
            data: {
              companyId,
              accountId: roundOffLedgerId,
              voucherDate,
              debitCreditType: roundOffDc,
              amount: Math.abs(glVendorRoundOff),
              originalCurrency: transactionCurrency,
              originalAmount: Math.abs(vendorRoundOff),
              exchangeRate,
              sourceVoucherType: 'JOB_EXPENSE' as any,
              sourceVoucherId: voucher.id,
              sourceBillNumber: voucher.billNumber,
              narration: `Round Off for Contractor ${voucher.billNumber}`,
            },
          });
        }
      }

      // 4. Update Outstanding Bills (Payment Due)
      // Customer Receivable Bill
      if (existingCustBill) {
        const allocated = Number(existingCustBill.allocatedAmount || 0);
        const newOutstanding = Math.max(0, netClientTotal - allocated);
        const newStatus = (allocated === 0 || newOutstanding === netClientTotal)
          ? 'UNPAID'
          : (newOutstanding <= 0 ? 'PAID' : 'PARTIAL');

        await tx.outstandingBill.update({
          where: { id: existingCustBill.id },
          data: {
            accountId: partyId,
            billDate: voucherDate,
            dueDate: new Date(voucherDate.getTime() + 30 * 24 * 60 * 60 * 1000),
            originalAmount: netClientTotal,
            outstandingAmount: newOutstanding,
            status: newStatus as any,
            transactionCurrency: transactionCurrency as any,
            exchangeRate,
            originalAmountAlt: transactionCurrency === 'USD' ? netClientTotal * exchangeRate : netClientTotal / (exchangeRate || 1),
          },
        });
      } else {
        await tx.outstandingBill.create({
          data: {
            companyId,
            accountId: partyId,
            billNumber: voucher.billNumber,
            billDate: voucherDate,
            dueDate: new Date(voucherDate.getTime() + 30 * 24 * 60 * 60 * 1000),
            billType: 'DEBIT',
            originalAmount: netClientTotal,
            allocatedAmount: 0,
            outstandingAmount: netClientTotal,
            status: 'UNPAID',
            sourceVoucherType: 'JOB_INCOME' as any,
            sourceVoucherId: voucher.id,
            transactionCurrency: transactionCurrency as any,
            exchangeRate,
            originalAmountAlt: transactionCurrency === 'USD' ? netClientTotal * exchangeRate : netClientTotal / (exchangeRate || 1),
          },
        });
      }

      // Subcontractor Payable Bill
      if (subcontractorPartyId) {
        if (existingVendorBill) {
          const allocated = Number(existingVendorBill.allocatedAmount || 0);
          const newOutstanding = Math.max(0, netContractorPayable - allocated);
          const newStatus = (allocated === 0 || newOutstanding === netContractorPayable)
            ? 'UNPAID'
            : (newOutstanding <= 0 ? 'PAID' : 'PARTIAL');

          await tx.outstandingBill.update({
            where: { id: existingVendorBill.id },
            data: {
              accountId: subcontractorPartyId,
              billDate: voucherDate,
              dueDate: new Date(voucherDate.getTime() + 30 * 24 * 60 * 60 * 1000),
              originalAmount: netContractorPayable,
              outstandingAmount: newOutstanding,
              status: newStatus as any,
              transactionCurrency: transactionCurrency as any,
              exchangeRate,
              originalAmountAlt: transactionCurrency === 'USD' ? netContractorPayable * exchangeRate : netContractorPayable / (exchangeRate || 1),
            },
          });
        } else {
          await tx.outstandingBill.create({
            data: {
              companyId,
              accountId: subcontractorPartyId,
              billNumber: `JW-EXP-${voucher.billNumber}`,
              billDate: voucherDate,
              dueDate: new Date(voucherDate.getTime() + 30 * 24 * 60 * 60 * 1000),
              billType: 'CREDIT',
              originalAmount: netContractorPayable,
              allocatedAmount: 0,
              outstandingAmount: netContractorPayable,
              status: 'UNPAID',
              sourceVoucherType: 'JOB_EXPENSE' as any,
              sourceVoucherId: voucher.id,
              transactionCurrency: transactionCurrency as any,
              exchangeRate,
              originalAmountAlt: transactionCurrency === 'USD' ? netContractorPayable * exchangeRate : netContractorPayable / (exchangeRate || 1),
            },
          });
        }
      } else if (existingVendorBill) {
        await tx.outstandingBill.delete({ where: { id: existingVendorBill.id } });
      }

      return updated;
    });
  }

  /**
   * Stage 2 Complete & Bill Converted Stock (Posts 4-Way General Ledger Entries, GST & Outstanding Bills)
   */
  /**
   * GST charged by the subcontractor on extra charges is input tax credit, not job-work
   * cost: debit it to the CGST/SGST (same state) or IGST input ledger.
   */
  private async postVendorInputGst(
    tx: any,
    p: {
      companyId: number;
      voucherId: number;
      billNumber: string | null;
      voucherDate: Date;
      currency: string;
      exchangeRate: number;
      mult: number;
      vendorGst: number;
      vendorSameState: boolean;
      ledgers: { cgst: number; sgst: number; igst: number };
    },
  ): Promise<void> {
    const gst = Math.round(p.vendorGst * 100) / 100;
    if (gst <= 0) return;
    const half = Math.round((gst / 2) * 100) / 100;
    const parts = p.vendorSameState
      ? [
          { accountId: p.ledgers.cgst, amount: half, label: 'CGST' },
          { accountId: p.ledgers.sgst, amount: Math.round((gst - half) * 100) / 100, label: 'SGST' },
        ]
      : [{ accountId: p.ledgers.igst, amount: gst, label: 'IGST' }];
    for (const part of parts) {
      await tx.generalLedgerEntry.create({
        data: {
          companyId: p.companyId,
          accountId: part.accountId,
          voucherDate: p.voucherDate,
          debitCreditType: 'DEBIT',
          amount: Math.round(part.amount * p.mult * 100) / 100,
          originalCurrency: p.currency,
          originalAmount: part.amount,
          exchangeRate: p.exchangeRate,
          sourceVoucherType: 'JOB_EXPENSE' as any,
          sourceVoucherId: p.voucherId,
          sourceBillNumber: p.billNumber,
          narration: `Input ${part.label} on subcontractor extra charges for ${p.billNumber}`,
        },
      });
    }
  }

  async receiveAndBillJobWork(companyId: number, voucherId: number, data: Record<string, any>) {
    const voucher = await this.prisma.jobVoucher.findFirst({
      where: { id: voucherId, companyId, isDeleted: false },
      include: { party: true, subcontractorParty: true },
    });
    if (!voucher) throw new BadRequestException('Jobwork ticket not found');

    // A completed ticket has already posted its GL entries and outstanding bills.
    // Re-billing it would double the revenue, receivable and subcontractor payable.
    if (voucher.status === VoucherStatus.POSTED) {
      throw new BadRequestException('This jobwork ticket is already completed and billed. Cancel it to reverse the postings before re-billing.');
    }

    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    if (!company) throw new BadRequestException('Company not found');

    const outwardPolishedCarats = Number(data.outwardPolishedCarats) || 0;
    const outwardPieceCount = Number(data.outwardPieceCount) || 1;
    const isPartial = data.isPartial === true;

    const cumulativeOutwardCarats = Number(voucher.totalOutwardCarats || 0) + outwardPolishedCarats;
    const cumulativeOutwardPieces = Number(voucher.totalOutwardPieces || 0) + outwardPieceCount;
    const isFullyCompleted = !isPartial || cumulativeOutwardCarats >= Number(voucher.inwardRoughCarats);

    const clientTotal = (Number(voucher.inwardRoughCarats) * Number(voucher.clientBilledRate)) || Number(voucher.totalAmount);
    const contractorTotal = (Number(voucher.inwardRoughCarats) * Number(voucher.contractorExpenseRate)) || Number(voucher.contractorExpenseTotal);

    // Additional Costs: Array of { target: 'CLIENT' | 'VENDOR' | 'BOTH', amount, remarks, applyGst, gstPct }
    const additionalCosts: Array<{
      target: 'CLIENT' | 'VENDOR' | 'BOTH';
      amount: number | string;
      remarks?: string;
      applyGst?: boolean;
      gstPct?: number | string;
    }> = Array.isArray(data.additionalCosts) ? data.additionalCosts : [];

    const clientExtras = additionalCosts.filter(c => c.target === 'CLIENT' || c.target === 'BOTH');
    const vendorExtras = additionalCosts.filter(c => c.target === 'VENDOR' || c.target === 'BOTH');

    const additionalClientTotal = clientExtras.reduce((s, c) => s + Number(c.amount || 0), 0);
    const additionalVendorTotal = vendorExtras.reduce((s, c) => s + Number(c.amount || 0), 0);

    // Multi-currency calculation
    const currency = voucher.transactionCurrency || 'INR';
    const exRate = Number(voucher.exchangeRate) || 1.0;

    // GST Calculation
    // Primary voucher GST applies ONLY to clientTotal (main price)
    const gstPct = Number(voucher.gstRate || data.gstRate || 0);
    // Place of supply: party's state; a party without a state code is treated as intra-state.
    const partyState = voucher.party?.stateCode || company.stateCode;
    const isSameState = !company.stateCode || company.stateCode === partyState;

    // 1. Main price GST (uses voucher's primary gstPct strictly on clientTotal)
    let mainGstAmount = 0;
    if (gstPct > 0) {
      mainGstAmount = (clientTotal * gstPct) / 100;
    }

    // 2. Additional charges GST (calculated per charge using each charge's individual gstPct)
    let additionalGstAmount = 0;
    for (const charge of clientExtras) {
      if (charge.applyGst !== false) {
        const chargeGstPct = Number(charge.gstPct ?? gstPct);
        if (chargeGstPct > 0) {
          additionalGstAmount += (Number(charge.amount || 0) * chargeGstPct) / 100;
        }
      }
    }

    // 3. Subcontractor / Vendor additional charges GST
    let additionalVendorGst = 0;
    for (const charge of vendorExtras) {
      if (charge.applyGst !== false) {
        const chargeGstPct = Number(charge.gstPct ?? gstPct);
        if (chargeGstPct > 0) {
          additionalVendorGst += (Number(charge.amount || 0) * chargeGstPct) / 100;
        }
      }
    }

    const totalGstAmount = mainGstAmount + additionalGstAmount;
    let cgst = 0;
    let sgst = 0;
    let igst = 0;

    if (totalGstAmount > 0) {
      if (isSameState) {
        cgst = Math.round((totalGstAmount / 2) * 100) / 100;
        sgst = Math.round((totalGstAmount / 2) * 100) / 100;
      } else {
        igst = Math.round(totalGstAmount * 100) / 100;
      }
    }

    const adjustedClientTotal = clientTotal + additionalClientTotal;
    const rawNetClientTotal = adjustedClientTotal + cgst + sgst + igst;
    const netClientTotal = Math.round(rawNetClientTotal);
    const clientRoundOff = Math.round((netClientTotal - rawNetClientTotal) * 100) / 100;

    const rawContractorTotal = contractorTotal + additionalVendorTotal + additionalVendorGst;

    // Contractor TDS Calculation (Sec 194C)
    const contractorTdsApplicable = Boolean(data.contractorTdsApplicable ?? voucher.contractorTdsApplicable ?? false);
    const contractorTdsSection = data.contractorTdsSection || voucher.contractorTdsSection || '194C';
    const contractorTdsRate = data.contractorTdsRate !== undefined && data.contractorTdsRate !== ''
      ? Number(data.contractorTdsRate)
      : (voucher.contractorTdsRate !== null && voucher.contractorTdsRate !== undefined ? Number(voucher.contractorTdsRate) : 0);

    const contractorBaseTaxable = contractorTotal + additionalVendorTotal;
    let contractorTdsAmount = 0;
    if (contractorTdsApplicable) {
      if (data.contractorTdsAmount !== undefined && Number(data.contractorTdsAmount) > 0) {
        contractorTdsAmount = Math.round(Number(data.contractorTdsAmount) * 100) / 100;
      } else if (contractorTdsRate > 0) {
        contractorTdsAmount = Math.round(((contractorBaseTaxable * contractorTdsRate) / 100) * 100) / 100;
      }
    }

    const netContractorPayable = Math.round(rawContractorTotal - contractorTdsAmount);
    const vendorRoundOff = Math.round((netContractorPayable - (rawContractorTotal - contractorTdsAmount)) * 100) / 100;

    // Ledger account lookup (existing Job Work heads, no duplicate groups)
    const incomeLedgerId = await this.resolveJobLedger(companyId, 'INCOME');
    const expenseLedgerId = await this.resolveJobLedger(companyId, 'EXPENSE');
    const cgstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'CGST Input/Output', 'Duties & Taxes');
    const sgstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'SGST Input/Output', 'Duties & Taxes');
    const igstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'IGST Input/Output', 'Duties & Taxes');

    return this.prisma.$transaction(async (tx) => {
      // 1. Update Voucher
      const updated = await tx.jobVoucher.update({
        where: { id: voucherId },
        data: {
          outwardPolishedCarats,
          outwardPieceCount,
          totalOutwardCarats: cumulativeOutwardCarats,
          totalOutwardPieces: cumulativeOutwardPieces,
          isFullyCompleted,
          status: isFullyCompleted ? VoucherStatus.POSTED : VoucherStatus.DRAFT,
          contractorExpenseTotal: netContractorPayable,
          contractorTdsApplicable,
          contractorTdsSection,
          contractorTdsRate,
          contractorTdsAmount,
          cgstAmount: cgst,
          sgstAmount: sgst,
          igstAmount: igst,
          roundOff: clientRoundOff,
          netAmount: netClientTotal,
        },
      });

      // Save additional charges
      if (additionalCosts.length > 0) {
        for (const charge of additionalCosts) {
          const amt = Number(charge.amount);
          if (amt > 0) {
            await tx.jobAdditionalCharge.create({
              data: {
                jobVoucherId: voucher.id,
                chargeTarget: charge.target,
                amount: amt,
                remarks: charge.remarks || null,
                applyGst: charge.applyGst !== false,
                gstPct: charge.applyGst !== false ? Number(charge.gstPct ?? gstPct) : 0,
              },
            });
          }
        }
      }

      // Bill exactly once, when the ticket becomes fully completed. Earlier partial
      // receipts only record the accumulated outward quantities above; posting the
      // GL entries and outstanding bills on every partial receipt double-counts the
      // revenue, receivable and subcontractor payable (all under one billNumber).
      if (!isFullyCompleted) {
        return updated;
      }

      // 2. Post 4-Way Double-Entry General Ledger Entries (GL is ALWAYS in base company currency INR)
      const isUsd = currency === 'USD';
      const mult = isUsd ? exRate : 1.0;

      const glNetClientTotal = Math.round(netClientTotal * mult * 100) / 100;
      const glClientTotal = Math.round(adjustedClientTotal * mult * 100) / 100;
      const glCgst = Math.round(cgst * mult * 100) / 100;
      const glSgst = Math.round(sgst * mult * 100) / 100;
      const glIgst = Math.round(igst * mult * 100) / 100;

      // A. Customer Account (Party): Debit Customer Receivable (Net Total including Tax & extras)
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: voucher.partyId,
          voucherDate: voucher.voucherDate,
          debitCreditType: 'DEBIT',
          amount: glNetClientTotal,
          originalCurrency: currency,
          originalAmount: netClientTotal,
          exchangeRate: exRate,
          sourceVoucherType: 'JOB_INCOME' as any,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucher.billNumber,
          narration: `Jobwork Customer Invoice ${voucher.billNumber}${additionalClientTotal > 0 ? ` (incl. extra charges ₹${additionalClientTotal})` : ''}`,
        },
      });

      // B. Job Work Income Account: Credit Operating Revenue (includes client & both extras)
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: incomeLedgerId,
          voucherDate: voucher.voucherDate,
          debitCreditType: 'CREDIT',
          amount: glClientTotal,
          originalCurrency: currency,
          originalAmount: adjustedClientTotal,
          exchangeRate: exRate,
          sourceVoucherType: 'JOB_INCOME' as any,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucher.billNumber,
          narration: `Jobwork Revenue Billed for ${voucher.billNumber}${additionalClientTotal > 0 ? ` (incl. extra charges ₹${additionalClientTotal})` : ''}`,
        },
      });

      // GST Entries
      if (cgst > 0) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: cgstLedgerId,
            voucherDate: voucher.voucherDate,
            debitCreditType: 'CREDIT',
            amount: glCgst,
            originalCurrency: currency,
            originalAmount: cgst,
            exchangeRate: exRate,
            sourceVoucherType: 'JOB_INCOME' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `CGST Output for ${voucher.billNumber}`,
          },
        });
      }
      if (sgst > 0) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: sgstLedgerId,
            voucherDate: voucher.voucherDate,
            debitCreditType: 'CREDIT',
            amount: glSgst,
            originalCurrency: currency,
            originalAmount: sgst,
            exchangeRate: exRate,
            sourceVoucherType: 'JOB_INCOME' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `SGST Output for ${voucher.billNumber}`,
          },
        });
      }
      if (igst > 0) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: igstLedgerId,
            voucherDate: voucher.voucherDate,
            debitCreditType: 'CREDIT',
            amount: glIgst,
            originalCurrency: currency,
            originalAmount: igst,
            exchangeRate: exRate,
            sourceVoucherType: 'JOB_INCOME' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `IGST Output for ${voucher.billNumber}`,
          },
        });
      }

      // Client Round Off Entry
      if (Math.abs(clientRoundOff) > 0.001) {
        const roundOffLedgerId = await getOrCreateDefaultAccount(
          this.prisma,
          companyId,
          'Round-off A/c',
          'Indirect Expenses',
          'EXPENSE',
        );
        const glRoundOff = Math.round(clientRoundOff * mult * 100) / 100;
        const roundOffDc = clientRoundOff < 0 ? 'DEBIT' : 'CREDIT';
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: roundOffLedgerId,
            voucherDate: voucher.voucherDate,
            debitCreditType: roundOffDc,
            amount: Math.abs(glRoundOff),
            originalCurrency: currency,
            originalAmount: Math.abs(clientRoundOff),
            exchangeRate: exRate,
            sourceVoucherType: 'JOB_INCOME' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `Round Off for ${voucher.billNumber}`,
          },
        });
      }

      // C. Job Work Expense Account: Debit Operating Expense (includes vendor & both extras)
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: expenseLedgerId,
          voucherDate: voucher.voucherDate,
          debitCreditType: 'DEBIT',
          amount: Math.round((rawContractorTotal - additionalVendorGst) * mult * 100) / 100,
          originalCurrency: currency,
          originalAmount: Math.round((rawContractorTotal - additionalVendorGst) * 100) / 100,
          exchangeRate: exRate,
          sourceVoucherType: 'JOB_EXPENSE' as any,
          sourceVoucherId: voucher.id,
          sourceBillNumber: voucher.billNumber,
          narration: `Jobwork Contractor Cost for ${voucher.billNumber}${additionalVendorTotal > 0 ? ` (incl. extra charges ₹${additionalVendorTotal})` : ''}`,
        },
      });

      await this.postVendorInputGst(tx, {
        companyId,
        voucherId: voucher.id,
        billNumber: voucher.billNumber,
        voucherDate: voucher.voucherDate,
        currency,
        exchangeRate: exRate,
        mult,
        vendorGst: additionalVendorGst,
        vendorSameState:
          !company?.stateCode || (voucher.subcontractorParty?.stateCode || company.stateCode) === company.stateCode,
        ledgers: { cgst: cgstLedgerId, sgst: sgstLedgerId, igst: igstLedgerId },
      });

      // D. Subcontractor Account (Factory Vendor): Credit Subcontractor Payable (net of TDS)
      if (voucher.subcontractorPartyId) {
        const glNetContractorPayable = Math.round(netContractorPayable * mult * 100) / 100;
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: voucher.subcontractorPartyId,
            voucherDate: voucher.voucherDate,
            debitCreditType: 'CREDIT',
            amount: glNetContractorPayable,
            originalCurrency: currency,
            originalAmount: netContractorPayable,
            exchangeRate: exRate,
            sourceVoucherType: 'JOB_EXPENSE' as any,
            sourceVoucherId: voucher.id,
            sourceBillNumber: voucher.billNumber,
            narration: `Jobwork Contractor Payable for ${voucher.billNumber}${contractorTdsAmount > 0 ? ` (net of TDS ₹${contractorTdsAmount})` : ''}`,
          },
        });

        // E. TDS Payable - Sec 194C
        if (contractorTdsAmount > 0) {
          const tdsAccountName = `TDS Payable - Sec ${contractorTdsSection}`;
          const tdsLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, tdsAccountName, 'Duties & Taxes', 'LIABILITY');
          const glTds = Math.round(contractorTdsAmount * mult * 100) / 100;
          await tx.generalLedgerEntry.create({
            data: {
              companyId,
              accountId: tdsLedgerId,
              voucherDate: voucher.voucherDate,
              debitCreditType: 'CREDIT',
              amount: glTds,
              originalCurrency: currency,
              originalAmount: contractorTdsAmount,
              exchangeRate: exRate,
              sourceVoucherType: 'JOB_EXPENSE' as any,
              sourceVoucherId: voucher.id,
              sourceBillNumber: voucher.billNumber,
              narration: `TDS Sec ${contractorTdsSection} on Jobwork for ${voucher.billNumber}`,
            },
          });
        }

        // Vendor Round Off Entry
        if (Math.abs(vendorRoundOff) > 0.001) {
          const roundOffLedgerId = await getOrCreateDefaultAccount(
            this.prisma,
            companyId,
            'Round-off A/c',
            'Indirect Expenses',
            'EXPENSE',
          );
          const glVendorRoundOff = Math.round(vendorRoundOff * mult * 100) / 100;
          const roundOffDc = vendorRoundOff < 0 ? 'CREDIT' : 'DEBIT';
          await tx.generalLedgerEntry.create({
            data: {
              companyId,
              accountId: roundOffLedgerId,
              voucherDate: voucher.voucherDate,
              debitCreditType: roundOffDc,
              amount: Math.abs(glVendorRoundOff),
              originalCurrency: currency,
              originalAmount: Math.abs(vendorRoundOff),
              exchangeRate: exRate,
              sourceVoucherType: 'JOB_EXPENSE' as any,
              sourceVoucherId: voucher.id,
              sourceBillNumber: voucher.billNumber,
              narration: `Round Off for Contractor ${voucher.billNumber}`,
            },
          });
        }
      }

      // 3. Create Outstanding Bills (Receivable & Payable)
      // Customer Receivable Bill
      await tx.outstandingBill.create({
        data: {
          companyId,
          accountId: voucher.partyId,
          billNumber: voucher.billNumber,
          billDate: voucher.voucherDate,
          dueDate: new Date(voucher.voucherDate.getTime() + 30 * 24 * 60 * 60 * 1000), // 30 days due
          billType: 'DEBIT',
          originalAmount: netClientTotal,
          allocatedAmount: 0,
          outstandingAmount: netClientTotal,
          status: 'UNPAID',
          sourceVoucherType: 'JOB_INCOME' as any,
          sourceVoucherId: voucher.id,
          transactionCurrency: currency as any,
          exchangeRate: exRate,
          originalAmountAlt: currency === 'USD' ? round2(netClientTotal * exRate) : (exRate > 1 ? round2(netClientTotal / exRate) : 0),
        },
      });

      // Subcontractor Payable Bill
      if (voucher.subcontractorPartyId) {
        await tx.outstandingBill.create({
          data: {
            companyId,
            accountId: voucher.subcontractorPartyId,
            billNumber: `JW-EXP-${voucher.billNumber}`,
            billDate: voucher.voucherDate,
            dueDate: new Date(voucher.voucherDate.getTime() + 30 * 24 * 60 * 60 * 1000),
            billType: 'CREDIT',
            originalAmount: netContractorPayable,
            allocatedAmount: 0,
            outstandingAmount: netContractorPayable,
            status: 'UNPAID',
            sourceVoucherType: 'JOB_EXPENSE' as any,
            sourceVoucherId: voucher.id,
            transactionCurrency: currency as any,
            exchangeRate: exRate,
            originalAmountAlt: currency === 'USD' ? round2(netContractorPayable * exRate) : (exRate > 1 ? round2(netContractorPayable / exRate) : 0),
          },
        });
      }

      return updated;
    });
  }

  /**
   * Cancel / Reverse a Job Work Ticket
   */
  async cancelUnifiedJobWork(companyId: number, voucherId: number) {
    await assertExistingVoucherOpen(this.prisma, companyId, 'job', voucherId); // FY-02
    const voucher = await this.prisma.jobVoucher.findFirst({
      where: { id: voucherId, companyId, isDeleted: false },
    });
    if (!voucher) throw new BadRequestException('Jobwork ticket not found');

    return this.prisma.$transaction(async (tx) => {
      // 1. Delete associated General Ledger Entries
      await tx.generalLedgerEntry.deleteMany({
        where: {
          companyId,
          sourceVoucherId: voucherId,
          sourceVoucherType: { in: ['JOB_INCOME', 'JOB_EXPENSE'] as any[] },
        },
      });

      // 2. Delete associated Outstanding Bills
      await tx.outstandingBill.deleteMany({
        where: {
          companyId,
          sourceVoucherId: voucherId,
          sourceVoucherType: { in: ['JOB_INCOME', 'JOB_EXPENSE'] as any[] },
        },
      });

      // 2b. Delete associated Additional Charges
      await tx.jobAdditionalCharge.deleteMany({
        where: { jobVoucherId: voucherId },
      });

      // 3. Mark Voucher as CANCELLED & DRAFT (or Soft Deleted)
      const updated = await tx.jobVoucher.update({
        where: { id: voucherId },
        data: {
          status: VoucherStatus.CANCELLED,
          outwardPolishedCarats: null,
          outwardPieceCount: null,
          totalOutwardCarats: 0,
          totalOutwardPieces: 0,
          isFullyCompleted: false,
          cgstAmount: 0,
          sgstAmount: 0,
          igstAmount: 0,
          netAmount: 0,
        },
      });

      return updated;
    });
  }

  /**
   * Generate Printable PDF Invoice / Outward Delivery Voucher
   */
  async generateJobWorkPdf(companyId: number, voucherId: number, mode: 'CLIENT' | 'SUBCONTRACTOR' = 'CLIENT'): Promise<Buffer> {
    const voucher = await this.prisma.jobVoucher.findFirst({
      where: { id: voucherId, companyId, isDeleted: false },
      include: { party: true, subcontractorParty: true, additionalCharges: true },
    });
    if (!voucher) throw new BadRequestException('Jobwork ticket not found');

    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const companyName = company?.companyName || '';
    const companyAddress = [company?.addressLine1, company?.city].filter(Boolean).join(', ');

    const PDFDocument = require('pdfkit');

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];

      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', (err: Error) => reject(err));

      const primaryColor = '#0F172A';
      const secondaryColor = '#475569';
      const lightBorder = '#E2E8F0';

      const isClientMode = mode === 'CLIENT';
      const isUsd = voucher.transactionCurrency === 'USD';
      const currSymbol = isUsd ? '$' : '₹';

      // Header
      doc.fillColor(primaryColor).fontSize(18).font('Helvetica-Bold').text(companyName.toUpperCase(), 40, 40);
      const companyLine = [companyAddress ? `Address: ${companyAddress}` : '', company?.gstinNumber ? `GSTIN: ${company.gstinNumber}` : '']
        .filter(Boolean).join(' | ');
      if (companyLine) doc.fillColor(secondaryColor).fontSize(9).font('Helvetica').text(companyLine, 40, 62);

      const docTitle = isClientMode ? 'JOB WORK INVOICE' : 'SUBCONTRACTOR WORK ORDER';
      doc.fillColor(primaryColor).fontSize(13).font('Helvetica-Bold').text(docTitle, 350, 40, { align: 'right', width: 205 });
      doc.fillColor(secondaryColor).fontSize(9).font('Helvetica').text(`Voucher #: ${voucher.voucherNumber || voucher.billNumber}`, 350, 58, { align: 'right', width: 205 });
      doc.fillColor(secondaryColor).fontSize(9).font('Helvetica').text(`Date: ${new Date(voucher.voucherDate).toLocaleDateString('en-IN')}`, 350, 70, { align: 'right', width: 205 });

      doc.strokeColor(lightBorder).lineWidth(1).moveTo(40, 88).lineTo(555, 88).stroke();

      // Privacy-guarded Party Box
      if (isClientMode) {
        doc.fillColor(primaryColor).fontSize(10).font('Helvetica-Bold').text('BILLED TO (CLIENT):', 40, 100);
        doc.fillColor(secondaryColor).fontSize(10).font('Helvetica-Bold').text(voucher.party?.accountName || '—', 40, 114);
        const partyLine = [voucher.party?.city ? `Location: ${voucher.party.city}` : '', voucher.party?.gstinNumber ? `GSTIN: ${voucher.party.gstinNumber}` : '']
          .filter(Boolean).join(' | ');
        if (partyLine) {
          doc.fillColor(secondaryColor).fontSize(9).font('Helvetica').text(partyLine, 40, 128);
        }
      } else {
        doc.fillColor(primaryColor).fontSize(10).font('Helvetica-Bold').text('ISSUED TO (SUBCONTRACTOR UNIT):', 40, 100);
        doc.fillColor(secondaryColor).fontSize(10).font('Helvetica-Bold').text(voucher.subcontractorParty?.accountName || '—', 40, 114);
        const subLine = [voucher.subcontractorParty?.city ? `Location: ${voucher.subcontractorParty.city}` : '', voucher.subcontractorParty?.gstinNumber ? `GSTIN: ${voucher.subcontractorParty.gstinNumber}` : '']
          .filter(Boolean).join(' | ');
        if (subLine) {
          doc.fillColor(secondaryColor).fontSize(9).font('Helvetica').text(subLine, 40, 128);
        }
      }

      // Table Header
      const tableTop = 150;
      doc.fillColor('#F8FAFC').rect(40, tableTop, 515, 24).fill();
      doc.strokeColor(lightBorder).rect(40, tableTop, 515, 24).stroke();

      doc.fillColor(primaryColor).fontSize(9).font('Helvetica-Bold');
      doc.text('Service Type', 48, tableTop + 7, { width: 150 });
      doc.text('Inward Rough', 200, tableTop + 7, { width: 80, align: 'right' });
      doc.text('Outward Polished', 290, tableTop + 7, { width: 80, align: 'right' });
      doc.text(`Rate (${currSymbol}/ct)`, 380, tableTop + 7, { width: 70, align: 'right' });
      doc.text(`Amount (${currSymbol})`, 460, tableTop + 7, { width: 85, align: 'right' });

      // Table Row Data
      const inCarats = Number(voucher.inwardRoughCarats || 0);
      const rate = isClientMode ? Number(voucher.clientBilledRate || 0) : Number(voucher.contractorExpenseRate || 0);
      const lineTotal = isClientMode
        ? Number(voucher.totalAmount || (inCarats * rate))
        : Number(voucher.contractorExpenseTotal || (inCarats * rate));

      const outCarats = voucher.outwardPolishedCarats ? Number(voucher.outwardPolishedCarats) : null;
      const outPcs = voucher.outwardPieceCount ? Number(voucher.outwardPieceCount) : null;

      const rowTop = tableTop + 30;
      doc.fillColor(secondaryColor).fontSize(9).font('Helvetica');
      doc.text(JOB_SERVICE_LABELS[voucher.serviceType || ''] || voucher.serviceType || '—', 48, rowTop, { width: 150 });
      doc.text(`${inCarats.toFixed(3)} ct (${voucher.inwardPieceCount || 1} pcs)`, 170, rowTop, { width: 110, align: 'right' });
      doc.text(outCarats !== null ? `${outCarats.toFixed(3)} ct (${outPcs || 1} pcs)` : 'In Process', 290, rowTop, { width: 80, align: 'right' });
      doc.text(rate.toFixed(2), 380, rowTop, { width: 70, align: 'right' });
      doc.text(lineTotal.toFixed(2), 460, rowTop, { width: 85, align: 'right' });

      // Additional Charges rows
      const relevantCharges = ((voucher as any).additionalCharges || []).filter((c: any) =>
        isClientMode
          ? (c.chargeTarget === 'CLIENT' || c.chargeTarget === 'BOTH')
          : (c.chargeTarget === 'VENDOR' || c.chargeTarget === 'BOTH'),
      );

      let lastRowY = rowTop;
      let totalAddlGst = 0;
      for (const charge of relevantCharges) {
        lastRowY += 16;
        doc.fillColor(secondaryColor).fontSize(8.5).font('Helvetica');
        const chgAmt = Number(charge.amount || 0);
        const applyGst = charge.applyGst !== false;
        const chgGstPct = applyGst ? Number(charge.gstPct ?? voucher.gstRate ?? 0) : 0;
        const chgGstAmt = chgGstPct > 0 ? (chgAmt * chgGstPct) / 100 : 0;
        totalAddlGst += chgGstAmt;
        const chgTotal = chgAmt + chgGstAmt;

        const gstNote = (applyGst && chgGstPct > 0)
          ? ` (Base: ₹${chgAmt.toFixed(2)} | GST ${chgGstPct}%: +₹${chgGstAmt.toFixed(2)} | Total: ₹${chgTotal.toFixed(2)})`
          : ` (Base: ₹${chgAmt.toFixed(2)} | GST Exempt)`;

        const label = `Additional Charge: ${charge.remarks || 'Extra Cost'}${gstNote}`;
        doc.text(label, 48, lastRowY, { width: 330 });
        doc.text(chgAmt.toFixed(2), 380, lastRowY, { width: 70, align: 'right' });
        doc.text(chgAmt.toFixed(2), 460, lastRowY, { width: 85, align: 'right' });
      }

      const additionalTotal = relevantCharges.reduce((s: number, c: any) => s + Number(c.amount || 0), 0);
      const grossAmount = lineTotal + additionalTotal;

      // Financial Summary
      const summaryTop = lastRowY + 25;
      doc.strokeColor(lightBorder).lineWidth(1).moveTo(40, summaryTop).lineTo(555, summaryTop).stroke();

      let cgst = 0;
      let sgst = 0;
      let igst = 0;
      let roundOff = 0;
      let netTotal = grossAmount;

      if (isClientMode) {
        cgst = Number(voucher.cgstAmount || 0);
        sgst = Number(voucher.sgstAmount || 0);
        igst = Number(voucher.igstAmount || 0);
        const rawNet = grossAmount + cgst + sgst + igst;
        netTotal = Math.round(Number(voucher.netAmount || rawNet));
        roundOff = Number(voucher.roundOff ?? (netTotal - rawNet));
      } else {
        // Vendor / Subcontractor Copy
        if (totalAddlGst > 0) {
          cgst = Math.round((totalAddlGst / 2) * 100) / 100;
          sgst = Math.round((totalAddlGst / 2) * 100) / 100;
        }
        const contractorTds = Number(voucher.contractorTdsAmount || 0);
        const rawNet = grossAmount + cgst + sgst - contractorTds;
        netTotal = Math.round(rawNet);
        roundOff = Math.round((netTotal - rawNet) * 100) / 100;
      }

      let currentY = summaryTop + 10;
      doc.fillColor(secondaryColor).fontSize(9).font('Helvetica').text('Gross Amount:', 350, currentY, { width: 110, align: 'right' });
      doc.text(`${currSymbol} ${grossAmount.toFixed(2)}`, 460, currentY, { width: 85, align: 'right' });

      if (cgst > 0) {
        currentY += 14;
        doc.text('CGST:', 350, currentY, { width: 110, align: 'right' });
        doc.text(`${currSymbol} ${cgst.toFixed(2)}`, 460, currentY, { width: 85, align: 'right' });
      }
      if (sgst > 0) {
        currentY += 14;
        doc.text('SGST:', 350, currentY, { width: 110, align: 'right' });
        doc.text(`${currSymbol} ${sgst.toFixed(2)}`, 460, currentY, { width: 85, align: 'right' });
      }
      if (igst > 0) {
        currentY += 14;
        doc.text('IGST:', 350, currentY, { width: 110, align: 'right' });
        doc.text(`${currSymbol} ${igst.toFixed(2)}`, 460, currentY, { width: 85, align: 'right' });
      }

      if (!isClientMode && Number(voucher.contractorTdsAmount || 0) > 0) {
        currentY += 14;
        doc.fillColor('#dc2626').text(`Less: TDS Sec ${voucher.contractorTdsSection || '194C'}${voucher.contractorTdsRate ? ` (${voucher.contractorTdsRate}%)` : ''}:`, 270, currentY, { width: 190, align: 'right' });
        doc.text(`-${currSymbol} ${Number(voucher.contractorTdsAmount).toFixed(2)}`, 460, currentY, { width: 85, align: 'right' });
        doc.fillColor(secondaryColor);
      }

      if (Math.abs(roundOff) > 0.001) {
        currentY += 14;
        doc.text('Round Off:', 350, currentY, { width: 110, align: 'right' });
        const sign = roundOff >= 0 ? '+' : '-';
        doc.text(`${sign}${currSymbol} ${Math.abs(roundOff).toFixed(2)}`, 460, currentY, { width: 85, align: 'right' });
      }

      currentY += 16;
      doc.fillColor(primaryColor).fontSize(11).font('Helvetica-Bold').text(isClientMode ? 'NET CLIENT RECEIVABLE:' : 'NET CONTRACTOR PAYABLE:', 300, currentY, { width: 160, align: 'right' });
      doc.text(`${currSymbol} ${netTotal.toFixed(2)}`, 460, currentY, { width: 85, align: 'right' });

      // Yield Metrics & Footer
      if (voucher.outwardPolishedCarats) {
        const yieldPct = ((Number(voucher.outwardPolishedCarats) / Number(voucher.inwardRoughCarats)) * 100).toFixed(2);
        doc.fillColor(primaryColor).fontSize(9).font('Helvetica-Bold').text(`Conversion Yield: ${yieldPct}%`, 40, summaryTop + 10);
        doc.fillColor(secondaryColor).fontSize(8).font('Helvetica').text(`Process Loss: ${(Number(voucher.inwardRoughCarats) - Number(voucher.outwardPolishedCarats)).toFixed(3)} ct`, 40, summaryTop + 24);
      }

      doc.fillColor(secondaryColor).fontSize(8).font('Helvetica').text(
        isClientMode ? 'This is a computer generated Client Jobwork Invoice.' : 'This is a computer generated Subcontractor Work Order Voucher.',
        40, 750, { align: 'center', width: 515 }
      );

      doc.end();
    });
  }
}

