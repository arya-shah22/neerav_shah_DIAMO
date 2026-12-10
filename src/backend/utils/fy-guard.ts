// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Financial Year posting guard (FY-01 / FY-02)
//
// Every voucher must belong to the financial year that CONTAINS its date,
// not to whichever FY happens to be active in the UI. These helpers:
//   1. find the company's FY that contains the voucher date,
//   2. reject dates that fall in no FY, or in a closed FY,
//   3. reject dates on or before that FY's "lock transactions up to" date.
// Use the returned FY id as the voucher's financialYearId so numbering and
// reports use the right year.
// ═══════════════════════════════════════════════════════════════

import { BadRequestException } from '@nestjs/common';
import type { FinancialYear, Prisma, PrismaClient } from '@prisma/client';

type PrismaLike = PrismaClient | Prisma.TransactionClient;
export type DateLike = string | Date | null | undefined;

/** Normalise a date (ISO string or Date) to a 'YYYY-MM-DD' key, or null. */
export function toDateKey(value: DateLike): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    const m = value.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
  }
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function displayDate(key: string): string {
  const [y, m, d] = key.split('-');
  return `${d}-${m}-${y}`;
}

function fyLabel(fy: FinancialYear): string {
  const from = toDateKey(fy.fromDate) || '';
  const to = toDateKey(fy.toDate) || '';
  return `${from.slice(0, 4)}-${to.slice(2, 4)}`;
}

/** The company's (non-deleted) FY that contains `date`, or null. No lock checks. */
export async function findFinancialYearForDate(
  prisma: PrismaLike,
  companyId: number,
  date: DateLike,
): Promise<FinancialYear | null> {
  const key = toDateKey(date);
  if (!key) return null;
  const day = new Date(`${key}T00:00:00.000Z`);
  return prisma.financialYear.findFirst({
    where: { companyId: Number(companyId), isDeleted: false, fromDate: { lte: day }, toDate: { gte: day } },
  });
}

/**
 * Find the company's FY that contains `date` and make sure postings on that
 * date are allowed. Throws a user-readable BadRequestException otherwise.
 * Returns the FY (use its id as the voucher's financialYearId).
 */
export async function assertDateOpenForPosting(
  prisma: PrismaLike,
  companyId: number,
  date: DateLike,
): Promise<FinancialYear> {
  const key = toDateKey(date);
  if (!key) throw new BadRequestException('A valid voucher date is required');

  const dayStart = new Date(`${key}T00:00:00.000Z`);
  const fy = await prisma.financialYear.findFirst({
    where: {
      companyId: Number(companyId),
      isDeleted: false,
      fromDate: { lte: dayStart },
      toDate: { gte: dayStart },
    },
  });

  if (!fy) {
    throw new BadRequestException(
      `No financial year exists for ${displayDate(key)}. Create that financial year first (Masters > Financial Year).`,
    );
  }
  if (fy.isClosed) {
    throw new BadRequestException(`Financial year ${fyLabel(fy)} is closed. Entries dated ${displayDate(key)} cannot be added, changed or deleted.`);
  }
  const lockKey = toDateKey(fy.lockTransactionUptoDate);
  if (lockKey && key <= lockKey) {
    throw new BadRequestException(
      `Financial year ${fyLabel(fy)} is locked up to ${displayDate(lockKey)}. Entries dated ${displayDate(key)} cannot be added, changed or deleted.`,
    );
  }
  return fy;
}

/**
 * Same check for an edit: the voucher's current date must be open, and so must
 * the new date when it changes. Returns the FY of the date the voucher will have.
 */
export async function assertEditAllowed(
  prisma: PrismaLike,
  companyId: number,
  currentDate: DateLike,
  newDate?: DateLike,
): Promise<FinancialYear> {
  const current = await assertDateOpenForPosting(prisma, companyId, currentDate);
  if (newDate && toDateKey(newDate) && toDateKey(newDate) !== toDateKey(currentDate)) {
    return assertDateOpenForPosting(prisma, companyId, newDate);
  }
  return current;
}

export type GuardedVoucherSource =
  | 'invoice' // sale or purchase table; pass invoiceTypeHint when known
  | 'sale'
  | 'purchase'
  | 'challan'
  | 'job'
  | 'cashbank'
  | 'journal'
  | 'loan';

/**
 * Load an existing voucher and check that it may be changed/deleted (its own
 * date is open, and `newDate` too when given). One-line guard for update and
 * delete methods. Silently returns null when the record does not exist so the
 * caller's own "not found" handling still runs.
 */
export async function assertExistingVoucherOpen(
  prisma: PrismaLike,
  companyId: number,
  source: GuardedVoucherSource,
  id: number,
  newDate?: DateLike,
  invoiceTypeHint?: string | null,
): Promise<FinancialYear | null> {
  const where = { id: Number(id), companyId: Number(companyId), isDeleted: false };
  let currentDate: Date | null = null;

  const fromSale = async () => (await prisma.saleInvoice.findFirst({ where, select: { invoiceDate: true } }))?.invoiceDate ?? null;
  const fromPurchase = async () => (await prisma.purchaseInvoice.findFirst({ where, select: { invoiceDate: true } }))?.invoiceDate ?? null;

  switch (source) {
    case 'invoice':
      if (invoiceTypeHint && String(invoiceTypeHint).toUpperCase().startsWith('PURCHASE')) {
        currentDate = await fromPurchase();
      } else if (invoiceTypeHint) {
        currentDate = await fromSale();
      } else {
        currentDate = (await fromSale()) ?? (await fromPurchase());
      }
      break;
    case 'sale':
      currentDate = await fromSale();
      break;
    case 'purchase':
      currentDate = await fromPurchase();
      break;
    case 'challan':
      currentDate = (await prisma.challanVoucher.findFirst({ where, select: { challanDate: true } }))?.challanDate ?? null;
      break;
    case 'job':
      currentDate = (await prisma.jobVoucher.findFirst({ where, select: { voucherDate: true } }))?.voucherDate ?? null;
      break;
    case 'cashbank':
      currentDate = (await prisma.cashBankVoucher.findFirst({ where, select: { voucherDate: true } }))?.voucherDate ?? null;
      break;
    case 'journal':
      currentDate = (await prisma.journalVoucher.findFirst({ where, select: { voucherDate: true } }))?.voucherDate ?? null;
      break;
    case 'loan':
      currentDate = (await prisma.loan.findFirst({ where, select: { loanDate: true } }))?.loanDate ?? null;
      break;
  }

  if (!currentDate) return null;
  return assertEditAllowed(prisma, companyId, currentDate, newDate);
}
