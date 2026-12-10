// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Shared Default Account Helper
// Ensures standard ledger accounts exist for a company.
// Used by: InvoiceService, JobService, ReportService, CashBank, Journal, Loan
// ═══════════════════════════════════════════════════════════════

import { Prisma, PrismaClient } from '@prisma/client';
import { DEFAULT_ACCOUNT_GROUPS } from '../modules/account-group/default-groups';

type PrismaLike = PrismaClient | Prisma.TransactionClient;

/** Standard system ledgers used by voucher postings (name + default group). */
export const FOREX_GAIN_LOSS_LEDGER = { name: 'Forex Gain/Loss', group: 'Indirect Income' } as const;
export const TDS_PAYABLE_LEDGER = { name: 'TDS Payable', group: 'Duties & Taxes' } as const;
export const TDS_RECEIVABLE_LEDGER = { name: 'TDS Receivable', group: 'Loans & Advances (Asset)' } as const;
export const INTEREST_INCOME_LEDGER = { name: 'Interest Income', group: 'Indirect Income' } as const;
export const INTEREST_EXPENSE_LEDGER = { name: 'Interest Expense', group: 'Indirect Expenses' } as const;
export const CGST_LEDGER = { name: 'CGST Input/Output', group: 'Duties & Taxes' } as const;
export const SGST_LEDGER = { name: 'SGST Input/Output', group: 'Duties & Taxes' } as const;
export const IGST_LEDGER = { name: 'IGST Input/Output', group: 'Duties & Taxes' } as const;

/**
 * Find (or create from the default chart) an account group by name, including
 * its parent group chain, so system groups never end up as orphan roots.
 */
async function getOrCreateGroup(
  prisma: PrismaLike,
  companyId: number,
  groupName: string,
  natureOverride?: string,
): Promise<{ id: number }> {
  const group = await prisma.accountGroup.findFirst({
    where: { companyId, groupName, isDeleted: false },
    select: { id: true },
  });
  if (group) return group;

  const defGroup = DEFAULT_ACCOUNT_GROUPS.find(
    (g) => g.groupName.toLowerCase() === groupName.toLowerCase(),
  );
  const parent = defGroup?.parentName
    ? await getOrCreateGroup(prisma, companyId, defGroup.parentName)
    : null;

  return prisma.accountGroup.create({
    data: {
      companyId,
      groupName,
      nature: defGroup?.nature || natureOverride || 'Liabilities',
      parentGroupId: parent?.id ?? null,
      isGlobal: defGroup ? true : false,
      sortOrder: defGroup?.sortOrder || 30,
    },
    select: { id: true },
  });
}

/**
 * Ensures a default ledger account exists (by name) for the given company.
 * If it doesn't exist, creates the group (if missing) and the account.
 *
 * @param prisma - Prisma client instance (or a transaction client)
 * @param companyId - The company ID
 * @param accountName - The ledger account name (e.g. 'Sales A/c')
 * @param groupName - The account group name (e.g. 'Sales Accounts')
 * @param natureOverride - Optional explicit nature (used by job service). If not provided, looks up from DEFAULT_ACCOUNT_GROUPS.
 * @returns The account ID
 */
export async function getOrCreateDefaultAccount(
  prisma: PrismaLike,
  companyId: number,
  accountName: string,
  groupName: string,
  natureOverride?: string,
): Promise<number> {
  const existing = await prisma.account.findFirst({
    where: { companyId, accountName, isDeleted: false },
  });
  if (existing) return existing.id;

  const group = await getOrCreateGroup(prisma, companyId, groupName, natureOverride);

  const created = await prisma.account.create({
    data: {
      companyId,
      accountGroupId: group.id,
      accountName,
      printName: accountName,
      status: 'ACTIVE',
      openingBalanceAmount: 0,
    },
  });
  return created.id;
}
