// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Account Service
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AccountStatus, GstRegType, DebitCreditType } from '@prisma/client';
import { hardDeleteAccount } from '../../utils/hard-delete';
import { findOrCreateStateCode } from '../../utils/state-resolver';
import {
  getOrCreateDefaultAccount,
  CGST_LEDGER, SGST_LEDGER, IGST_LEDGER,
  TDS_PAYABLE_LEDGER, TDS_RECEIVABLE_LEDGER, FOREX_GAIN_LOSS_LEDGER,
  INTEREST_INCOME_LEDGER, INTEREST_EXPENSE_LEDGER,
} from '../../utils/default-account-helper';

@Injectable()
export class AccountService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  async list(companyId: number, filters?: { search?: string; groupId?: number; isBroker?: boolean }) {
    const accounts = await this.prisma.account.findMany({
      where: {
        companyId,
        isDeleted: false,
        ...(filters?.groupId ? { accountGroupId: filters.groupId } : {}),
        ...(filters?.isBroker !== undefined ? { isBroker: filters.isBroker } : {}),
        ...(filters?.search
          ? { accountName: { contains: filters.search } }
          : {}),
      },
      orderBy: { accountName: 'asc' },
      include: {
        accountGroup: { select: { id: true, groupName: true, nature: true } },
        brokerProfile: true,
        broker: { select: { id: true, accountName: true } },
      },
    });

    const glEntries = await this.prisma.generalLedgerEntry.groupBy({
      by: ['accountId', 'debitCreditType'],
      where: { companyId },
      _sum: { amount: true }
    });

    return accounts.map(account => {
      const opening = Number(account.openingBalanceAmount) || 0;
      const isOpeningDebit = account.openingBalanceType === DebitCreditType.DEBIT;

      const accountGL = glEntries.filter(e => e.accountId === account.id);
      const debitSum = Number(accountGL.find(e => e.debitCreditType === DebitCreditType.DEBIT)?._sum?.amount) || 0;
      const creditSum = Number(accountGL.find(e => e.debitCreditType === DebitCreditType.CREDIT)?._sum?.amount) || 0;

      const balance = isOpeningDebit ? (opening + debitSum - creditSum) : (-opening + debitSum - creditSum);

      return {
        ...account,
        balance
      };
    });
  }

  async search(companyId: number, query?: string, limit = 200) {
    const cleanQuery = query ? query.trim() : '';
    return this.prisma.account.findMany({
      where: {
        companyId,
        isDeleted: false,
        status: AccountStatus.ACTIVE,
        ...(cleanQuery ? { accountName: { contains: cleanQuery } } : {}),
      },
      take: limit,
      orderBy: { accountName: 'asc' },
      select: {
        id: true,
        accountName: true,
        accountGroupId: true,
        isBroker: true,
        gstinNumber: true,
        status: true,
        accountGroup: {
          select: {
            id: true,
            groupName: true,
          },
        },
      },
    });
  }

  async get(id: number, companyId: number) {
    const account = await this.prisma.account.findFirst({
      where: { id, companyId, isDeleted: false },
      include: {
        accountGroup: { select: { id: true, groupName: true, nature: true } },
        brokerProfile: true,
        broker: { select: { id: true, accountName: true } },
      },
    });
    if (!account) throw new BadRequestException('Account not found');
    return account;
  }

  async create(companyId: number, data: Record<string, any>) {
    const addAllFirms = Boolean(data.addAllFirms);
    const targetCompanyIds = Array.isArray(data.targetCompanyIds) ? data.targetCompanyIds.map(Number) : [];

    // Resolve state name to state code if custom name is provided
    if (data.stateCode) {
      data.stateCode = await findOrCreateStateCode(this.prisma, data.stateCode);
    }

    // Get the name of the selected account group to match across other companies
    const currentGroup = await this.prisma.accountGroup.findFirst({
      where: { id: Number(data.accountGroupId), companyId, isDeleted: false },
    });
    if (!currentGroup) throw new BadRequestException('Selected Account Group not found');

    // Auto-detect if this is a broker based on group name
    const isBroker = currentGroup.groupName === 'Brokers';

    // ACC-03: GSTIN format/checksum, GSTIN state = State, GSTIN PAN = PAN
    this.validateTaxIds(data);

    // ACC-07: "Can this party buy & sell both?" no longer moves the account into
    // Sundry Debtors. The account is always saved under the group the user chose;
    // any party can be used on both sale and purchase documents.
    let companiesToProcess = [companyId];
    if (addAllFirms) {
      const allCompanies = await this.prisma.company.findMany({
        where: { isDeleted: false },
        select: { id: true },
      });
      companiesToProcess = allCompanies.map((c) => c.id);
    } else if (targetCompanyIds.length > 0) {
      companiesToProcess = Array.from(new Set([companyId, ...targetCompanyIds]));
    }

    let primaryAccount = null;

    for (const targetCoId of companiesToProcess) {
      let targetGroupId = Number(data.accountGroupId);
      if (targetCoId !== companyId) {
        const targetGroup = await this.prisma.accountGroup.findFirst({
          where: { companyId: targetCoId, groupName: currentGroup.groupName, isDeleted: false },
        });
        if (!targetGroup) {
          console.warn(`Group ${currentGroup.groupName} not found in company ${targetCoId}, skipping creation`);
          continue;
        }
        targetGroupId = targetGroup.id;
      }

      const dup = await this.prisma.account.findFirst({
        where: { companyId: targetCoId, accountName: (data.accountName as string).trim(), isDeleted: false },
      });
      if (dup) {
        if (!addAllFirms && targetCompanyIds.length === 0) {
          throw new BadRequestException('Account name already exists');
        }
        console.warn(`Account ${(data.accountName as string).trim()} already exists in company ${targetCoId}, skipping`);
        if (targetCoId === companyId) {
          primaryAccount = dup;
        }
        continue;
      }

      // CMP-01: the opening balance belongs to the active company only; copies
      // in other firms start at zero.
      const isOtherFirm = targetCoId !== companyId;
      const created = await this.prisma.account.create({
        data: {
          ...this.mapAccountFields({
            ...data,
            accountGroupId: targetGroupId,
            ...(isOtherFirm ? { openingBalanceAmount: 0, openingBalanceType: null } : {}),
          }),
          companyId: targetCoId,
          isBroker,
        },
        include: {
          accountGroup: { select: { id: true, groupName: true } },
        },
      });

      if (isBroker) {
        await this.prisma.brokerProfile.create({
          data: {
            accountId: created.id,
            brokeragePct: 0,
            addLess: 'LESS',
            tdsPct: 5,
          },
        });
      }

      if (targetCoId === companyId) {
        primaryAccount = created;
      }
    }

    if (!primaryAccount) {
      throw new BadRequestException('Account already exists or failed to create in the active company');
    }


    return primaryAccount;
  }

  async update(id: number, companyId: number, data: Record<string, any>) {
    const existing = await this.get(id, companyId);

    // Resolve state name to state code if custom name is provided
    if (data.stateCode) {
      data.stateCode = await findOrCreateStateCode(this.prisma, data.stateCode);
    }

    // ACC-03: GSTIN / PAN / State cross-check
    this.validateTaxIds(data);

    if (data.accountName && data.accountName !== existing.accountName) {
      await this.validateUniqueName(companyId, data.accountName as string, id);
    }
    if (data.accountGroupId) {
      await this.validateGroup(companyId, data.accountGroupId as number);
    }

    // Auto-detect isBroker based on updated group
    const currentGroup = await this.prisma.accountGroup.findFirst({
      where: { id: Number(data.accountGroupId || existing.accountGroupId), companyId, isDeleted: false },
    });
    const isBroker = currentGroup ? currentGroup.groupName === 'Brokers' : existing.isBroker;

    if (isBroker) {
      await this.prisma.brokerProfile.upsert({
        where: { accountId: id },
        create: {
          accountId: id,
          brokeragePct: 0,
          addLess: 'LESS',
          tdsPct: 5,
        },
        update: {},
      });
    }

    return this.prisma.account.update({
      where: { id },
      data: {
        ...this.mapAccountFields(data),
        isBroker,
        version: { increment: 1 },
      },
      include: {
        accountGroup: { select: { id: true, groupName: true } },
        brokerProfile: true,
      },
    });
  }

  async updateStatus(id: number, companyId: number, status: AccountStatus) {
    const existing = await this.prisma.account.findFirst({
      where: { id, companyId, isDeleted: false },
    });
    if (!existing) throw new BadRequestException('Account not found');

    return this.prisma.account.update({
      where: { id },
      data: { status },
    });
  }

  async delete(id: number, companyId: number) {
    await this.get(id, companyId);
    await hardDeleteAccount(this.prisma, id, companyId);
    return { id };
  }

  async assertAccountNameAvailable(companyId: number, name: string, excludeId?: number): Promise<void> {
    await this.validateUniqueName(companyId, name, excludeId);
  }

  private async validateUniqueName(companyId: number, name: string, excludeId?: number) {
    const trimmed = name.trim();
    if (!trimmed) throw new BadRequestException('Account name is required');

    const dup = await this.prisma.account.findFirst({
      where: {
        companyId,
        accountName: trimmed,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });
    if (!dup) return;

    if (dup.isDeleted) {
      await hardDeleteAccount(this.prisma, dup.id, companyId);
      return;
    }
    throw new BadRequestException(`Account "${trimmed}" already exists.`);
  }

  private async validateGroup(companyId: number, groupId: number) {
    const group = await this.prisma.accountGroup.findFirst({
      where: { id: groupId, companyId, isDeleted: false },
    });
    if (!group) throw new BadRequestException('Invalid account group');
  }

  private mapAccountFields(data: Record<string, any>) {
    return {
      accountGroupId: data.accountGroupId as number,
      accountName: data.accountName as string,
      printName: (data.printName as string) || (data.accountName as string) || null,
      status: (data.status as AccountStatus) || AccountStatus.ACTIVE,
      gstinNumber: (data.gstinNumber as string) || null,
      panNumber: (data.panNumber as string) || null,
      gstRegType: (data.gstRegType as GstRegType) || null,
      gstPct: (data.gstPct != null && !isNaN(Number(data.gstPct))) ? Number(data.gstPct) : null,
      brokerId: (data.brokerId && !isNaN(Number(data.brokerId))) ? Number(data.brokerId) : null,
      udyamMsme: (data.udyamMsme as string) || null,
      tdsLedgerId: (data.tdsLedgerId && !isNaN(Number(data.tdsLedgerId))) ? Number(data.tdsLedgerId) : null,
      tdsPct: (data.tdsPct != null && !isNaN(Number(data.tdsPct))) ? Number(data.tdsPct) : null,
      tcsPct: (data.tcsPct != null && !isNaN(Number(data.tcsPct))) ? Number(data.tcsPct) : null,
      creditDays: (!isNaN(Number(data.creditDays))) ? Number(data.creditDays) : 0,
      creditLimit: (!isNaN(Number(data.creditLimit))) ? Number(data.creditLimit) : 0,
      addressLine1: (data.addressLine1 as string) || null,
      addressLine2: (data.addressLine2 as string) || null,
      city: (data.city as string) || null,
      stateCode: (data.stateCode as string) || null,
      pincode: (data.pincode as string) || null,
      country: (data.country as string) || 'India',
      mobile: (data.mobile as string) || null,
      phone: (data.phone as string) || null,
      email: (data.email as string) || null,
      bankAccountNumber: (data.bankAccountNumber as string) || null,
      bankName: (data.bankName as string) || null,
      bankBranch: (data.bankBranch as string) || null,
      bankIfsc: (data.bankIfsc as string) || null,
      openingBalanceAmount: (!isNaN(Number(data.openingBalanceAmount))) ? Number(data.openingBalanceAmount) : 0,
      openingBalanceType: (data.openingBalanceType as DebitCreditType) || null,
    };
  }

  /**
   * ACC-03: cross-check GSTIN, PAN and State.
   * - GSTIN: 15-char format and check digit
   * - GSTIN state code (chars 1-2) must equal the account's State
   * - PAN embedded in GSTIN (chars 3-12) must equal the PAN entered
   * Normalises GSTIN/PAN to upper case in `data`.
   */
  private validateTaxIds(data: Record<string, any>) {
    const gstin = typeof data.gstinNumber === 'string' ? data.gstinNumber.trim().toUpperCase() : '';
    const pan = typeof data.panNumber === 'string' ? data.panNumber.trim().toUpperCase() : '';
    if (typeof data.gstinNumber === 'string') data.gstinNumber = gstin;
    if (typeof data.panNumber === 'string') data.panNumber = pan;

    if (pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      throw new BadRequestException(`PAN "${pan}" is not valid (format: AAAAA9999A)`);
    }
    if (!gstin) return;

    if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
      throw new BadRequestException(`GSTIN "${gstin}" is not valid (format: 99AAAAA9999A9Z9)`);
    }
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let sum = 0;
    for (let i = 0; i < 14; i++) {
      const product = chars.indexOf(gstin[i]) * (i % 2 === 0 ? 1 : 2);
      sum += Math.floor(product / 36) + (product % 36);
    }
    const expectedCheck = chars[(36 - (sum % 36)) % 36];
    if (gstin[14] !== expectedCheck) {
      throw new BadRequestException(`GSTIN "${gstin}" has an invalid check digit. Please re-check the number.`);
    }

    const state = typeof data.stateCode === 'string' ? data.stateCode.trim() : '';
    if (/^[0-9]{2}$/.test(state) && gstin.slice(0, 2) !== state) {
      throw new BadRequestException(`GSTIN state code ${gstin.slice(0, 2)} does not match the selected State (${state})`);
    }
    if (pan && gstin.slice(2, 12) !== pan) {
      throw new BadRequestException(`PAN ${pan} does not match the PAN inside the GSTIN (${gstin.slice(2, 12)})`);
    }
    if (!pan) data.panNumber = gstin.slice(2, 12);
  }

  /**
   * "Load Default Accounts".
   * ACC-01: ledgers are created with ZERO opening balances and no bank account
   *   numbers / IFSC (the user enters real ones), so the opening Trial Balance
   *   stays balanced.
   * GRP-02: ledgers go into the standard chart groups (Cash Accounts, Bank
   *   Accounts, ...) instead of creating a second "Cash-in-Hand" group with a
   *   raw "ASSET" nature.
   * JV-01 / FX-01 / LOAN-01: also seeds the TDS, Forex and Interest ledgers.
   */
  async seedDefaultAccounts(companyId: number) {
    const defaultAccounts: Array<{ name: string; group: string }> = [
      { name: 'Main Cash Account', group: 'Cash Accounts' },
      { name: 'HDFC Bank Ltd - Current A/c', group: 'Bank Accounts' },
      { name: 'ICICI Bank - Export A/c', group: 'Bank Accounts' },
      { name: 'Sales - Diamonds', group: 'Sales Accounts' },
      { name: 'Purchase - Rough Diamonds', group: 'Purchase Accounts' },
      { name: CGST_LEDGER.name, group: CGST_LEDGER.group },
      { name: SGST_LEDGER.name, group: SGST_LEDGER.group },
      { name: IGST_LEDGER.name, group: IGST_LEDGER.group },
      { name: TDS_PAYABLE_LEDGER.name, group: TDS_PAYABLE_LEDGER.group },
      { name: TDS_RECEIVABLE_LEDGER.name, group: TDS_RECEIVABLE_LEDGER.group },
      { name: FOREX_GAIN_LOSS_LEDGER.name, group: FOREX_GAIN_LOSS_LEDGER.group },
      { name: INTEREST_INCOME_LEDGER.name, group: INTEREST_INCOME_LEDGER.group },
      { name: INTEREST_EXPENSE_LEDGER.name, group: INTEREST_EXPENSE_LEDGER.group },
      { name: 'Job Work Expense', group: 'Direct Expenses' },
    ];

    let createdCount = 0;
    for (const item of defaultAccounts) {
      const existing = await this.prisma.account.findFirst({
        where: { companyId, accountName: item.name, isDeleted: false },
        select: { id: true },
      });
      if (!existing) {
        await getOrCreateDefaultAccount(this.prisma, companyId, item.name, item.group);
        createdCount++;
      }
    }
    return { success: true, createdCount };
  }
}
