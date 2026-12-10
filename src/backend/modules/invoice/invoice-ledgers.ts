// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Ledger resolution for invoice postings (POST-01)
//
// Invoices used to post to auto-created generic "Sales A/c" / "Purchase A/c"
// ledgers, so the company's own ledgers (e.g. "Sales - Diamonds" under Sales
// Accounts) were never used. The company's existing ledger in the matching
// group is now used; a generic ledger is created only when the group has none.
// ═══════════════════════════════════════════════════════════════

import { getOrCreateDefaultAccount } from '../../utils/default-account-helper';

type Db = any; // PrismaService or a transaction client

const GENERIC_NAMES: Record<'SALES' | 'PURCHASE', string> = {
  SALES: 'Sales A/c',
  PURCHASE: 'Purchase A/c',
};

const GROUP_NAMES: Record<'SALES' | 'PURCHASE', string> = {
  SALES: 'Sales Accounts',
  PURCHASE: 'Purchase Accounts',
};

/** Ids of a group and all of its descendant groups. */
async function groupTreeIds(db: Db, companyId: number, rootGroupId: number): Promise<number[]> {
  const groups: Array<{ id: number; parentGroupId: number | null }> = await db.accountGroup.findMany({
    where: { companyId, isDeleted: false },
    select: { id: true, parentGroupId: true },
  });
  const ids = new Set<number>([rootGroupId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of groups) {
      if (g.parentGroupId != null && ids.has(g.parentGroupId) && !ids.has(g.id)) {
        ids.add(g.id);
        grew = true;
      }
    }
  }
  return [...ids];
}

/**
 * The ledger that receives the revenue / purchase leg of an invoice.
 * Picks the company's own ledger under "Sales Accounts" / "Purchase Accounts"
 * (or a sub-group), preferring a named ledger over the generic auto-created
 * one and the oldest when there are several. Creates the generic ledger only
 * when the group holds no ledger at all.
 */
export async function resolveTradingLedgerId(db: Db, companyId: number, side: 'SALES' | 'PURCHASE'): Promise<number> {
  const group = await db.accountGroup.findFirst({
    where: { companyId, groupName: GROUP_NAMES[side], isDeleted: false },
    select: { id: true },
  });
  if (group) {
    const groupIds = await groupTreeIds(db, companyId, group.id);
    const ledgers: Array<{ id: number; accountName: string; status: string }> = await db.account.findMany({
      where: { companyId, isDeleted: false, accountGroupId: { in: groupIds } },
      select: { id: true, accountName: true, status: true },
      orderBy: { id: 'asc' },
    });
    const active = ledgers.filter((l) => l.status === 'ACTIVE');
    const pool = active.length > 0 ? active : ledgers;
    const named = pool.find((l) => l.accountName.trim().toLowerCase() !== GENERIC_NAMES[side].toLowerCase());
    if (named) return named.id;
    if (pool.length > 0) return pool[0].id;
  }
  return getOrCreateDefaultAccount(db, companyId, GENERIC_NAMES[side], GROUP_NAMES[side]);
}

/**
 * Expense ledger for brokerage (INV-10): an existing ledger whose name
 * contains "brokerage" in an expense group, otherwise "Brokerage A/c" under
 * Indirect Expenses.
 */
export async function resolveBrokerageLedgerId(db: Db, companyId: number): Promise<number> {
  const candidates: Array<{ id: number; accountGroup: { nature: string } | null }> = await db.account.findMany({
    where: { companyId, isDeleted: false, isBroker: false, accountName: { contains: 'brokerage' } },
    select: { id: true, accountGroup: { select: { nature: true } } },
    orderBy: { id: 'asc' },
  });
  const expense = candidates.find((c) => String(c.accountGroup?.nature ?? '').toLowerCase().startsWith('expense'));
  if (expense) return expense.id;
  return getOrCreateDefaultAccount(db, companyId, 'Brokerage A/c', 'Indirect Expenses', 'Expense');
}
