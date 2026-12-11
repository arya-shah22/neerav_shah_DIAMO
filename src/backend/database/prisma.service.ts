// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Prisma Service
// ═══════════════════════════════════════════════════════════════

import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { migrateLegacyPurchaseInvoices } from './legacy-invoice-migration';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  // In-memory cache for audit settings per company (avoids 1 extra query per write)
  private auditSettingsCache = new Map<number, { level: 'BASIC' | 'STANDARD' | 'DETAILED'; cachedAt: number }>();
  private static AUDIT_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

  // Current user context for audit logging (set per-request by IPC handler)
  private _currentUserId: number = 1;

  setCurrentUserId(userId: number) {
    this._currentUserId = userId;
  }

  getCurrentUserId(): number {
    return this._currentUserId;
  }

  private async getAuditLevel(companyId: number): Promise<'BASIC' | 'STANDARD' | 'DETAILED'> {
    const cached = this.auditSettingsCache.get(companyId);
    const now = Date.now();
    if (cached && (now - cached.cachedAt) < PrismaService.AUDIT_CACHE_TTL) {
      return cached.level;
    }

    let level: 'BASIC' | 'STANDARD' | 'DETAILED' = 'STANDARD';
    try {
      const settingsRec = await this.systemSetting.findFirst({
        where: { companyId, settingKey: 'AUDIT_SECURITY_SETTINGS' },
      });
      if (settingsRec && settingsRec.settingValue) {
        level = (settingsRec.settingValue as any).auditLevel || 'STANDARD';
      }
    } catch {
      // Fallback to STANDARD on error
    }

    this.auditSettingsCache.set(companyId, { level, cachedAt: now });
    return level;
  }

  constructor() {
    super({
      log: ['error'],
    });

    // Centralized Financial Year Period Lock Check & Database Audit Logging Middleware
    this.$use(async (params, next) => {
      const transactionModels = [
        'SaleInvoice',
        'PurchaseInvoice',
        'ChallanVoucher',
        'JournalVoucher',
        'CashBankVoucher',
        'JobVoucher',
        'Loan',
      ];

      const modelKey = params.model ? params.model.charAt(0).toLowerCase() + params.model.slice(1) : '';
      const isWrite = ['create', 'update', 'delete', 'createMany', 'updateMany', 'deleteMany'].includes(params.action);

      let existingRecord: any = null;
      let financialYearId: number | null = null;
      let voucherDate: Date | null = null;
      let companyId: number | null = null;

      const getTxDate = (data: any): Date | null => {
        if (!data) return null;
        const dateVal = data.voucherDate || data.invoiceDate || data.challanDate || data.loanDate || data.date;
        return dateVal ? new Date(dateVal) : null;
      };

      if (params.model && transactionModels.includes(params.model) && isWrite) {
        if (params.action === 'create') {
          financialYearId = params.args.data?.financialYearId;
          companyId = params.args.data?.companyId;
          voucherDate = getTxDate(params.args.data);
        } else if (params.action === 'createMany') {
          const list = Array.isArray(params.args.data) ? params.args.data : [params.args.data];
          if (list.length > 0) {
            financialYearId = list[0]?.financialYearId;
            companyId = list[0]?.companyId;
            voucherDate = getTxDate(list[0]);
          }
        } else if (params.action === 'update' || params.action === 'delete') {
          existingRecord = await (this as any)[modelKey].findUnique({
            where: params.args.where,
          });

          if (existingRecord) {
            financialYearId = existingRecord.financialYearId;
            companyId = existingRecord.companyId;
            voucherDate = getTxDate(existingRecord);

            if (params.action === 'update' && params.args.data) {
              const updatedDate = getTxDate(params.args.data);
              if (updatedDate) {
                voucherDate = updatedDate;
              }
            }
          }
        }

        // FY-02: check the FY the voucher date actually falls in (not just the
        // FY id stored on the record), so earlier years' locks are enforced.
        const fyIdsToCheck = new Set<number>();
        if (financialYearId) fyIdsToCheck.add(Number(financialYearId));
        if (companyId && voucherDate && !isNaN(voucherDate.getTime())) {
          const dateFy = await this.financialYear.findFirst({
            where: { companyId: Number(companyId), fromDate: { lte: voucherDate }, toDate: { gte: voucherDate } },
            select: { id: true },
          });
          if (dateFy) fyIdsToCheck.add(dateFy.id);
        }

        for (const fyId of fyIdsToCheck) {
          const fy = await this.financialYear.findUnique({
            where: { id: fyId },
          });

          if (fy) {
            if (fy.isClosed) {
              throw new Error('This financial year is closed and locked for all postings.');
            }
            if (fy.lockTransactionUptoDate && voucherDate) {
              const lockDate = new Date(fy.lockTransactionUptoDate);
              if (voucherDate <= lockDate) {
                throw new Error(`Transactions on or before ${lockDate.toLocaleDateString('en-IN')} are locked for this financial year.`);
              }
            }
          }
        }
      }

      // Execute actual query first so we can capture the final state for 'create' and 'update'
      const result = await next(params);

      // Now perform Audit Logging (non-blocking — fire and forget)
      if (params.model && transactionModels.includes(params.model) && isWrite) {
        // Capture values for the async closure
        const capturedCompanyId = companyId || result?.companyId || null;
        const capturedExistingRecord = existingRecord;
        const capturedResult = result;
        const capturedUserId = this._currentUserId;
        const capturedModel = params.model;
        const capturedAction = params.action;
        const capturedOverrideReason = params.args.data?.overrideReason || null;

        // Fire-and-forget: don't await audit log write — it runs in the background
        // so the main operation returns immediately
        if (capturedCompanyId) {
          setImmediate(async () => {
            try {
              const auditLevel = await this.getAuditLevel(capturedCompanyId);

              // Action mapping
              let action: 'CREATE' | 'UPDATE' | 'DELETE' = 'UPDATE';
              if (capturedAction.startsWith('create')) {
                action = 'CREATE';
              } else if (capturedAction.startsWith('delete')) {
                action = 'DELETE';
              }

              // Should log check
              const shouldLog =
                auditLevel === 'DETAILED' ||
                (auditLevel === 'STANDARD') ||
                (auditLevel === 'BASIC' && action === 'CREATE');

              if (shouldLog) {
                const entityId = capturedResult?.id || capturedExistingRecord?.id || 0;
                let beforeVal: any = null;
                let afterVal: any = null;

                if (auditLevel === 'DETAILED') {
                  beforeVal = capturedExistingRecord;
                  afterVal = action === 'DELETE' ? null : capturedResult;
                } else {
                  const vNum = capturedResult?.voucherNumber || capturedExistingRecord?.voucherNumber || capturedResult?.billNumber || capturedExistingRecord?.billNumber;
                  if (vNum) {
                    afterVal = { voucherNumber: vNum };
                  }
                }

                // Write to AuditLog with real userId
                await this.auditLog.create({
                  data: {
                    companyId: capturedCompanyId,
                    entityType: capturedModel!,
                    entityId,
                    action,
                    beforeValue: beforeVal,
                    afterValue: afterVal,
                    userId: capturedUserId,
                    ipAddress: '127.0.0.1',
                    hostname: 'localhost',
                    overrideReason: capturedOverrideReason,
                  }
                });
              }
            } catch (auditErr) {
              console.error('Audit logging failed in Prisma middleware:', auditErr);
            }
          });
        }
      }

      return result;
    });
  }

  async onModuleInit() {
    // Retry connection with exponential backoff (handles MySQL startup delay)
    const MAX_RETRIES = 3;
    const BASE_DELAY_MS = 2000;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        await this.$connect();
        console.log(`[PrismaService] Database connected successfully${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
        break;
      } catch (error) {
        if (attempt === MAX_RETRIES) {
          console.warn(`[PrismaService] Database connection not ready yet during startup (will auto-connect on demand):`, (error as any).message || error);
          break;
        }
        const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
        console.warn(`[PrismaService] Connection attempt ${attempt} failed, retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }

    try {
      await migrateLegacyPurchaseInvoices(this);
    } catch (migErr) {
      console.warn('[PrismaService] Deferred legacy invoice migration until database connection is established');
    }

    try {
      const cols = await this.$queryRawUnsafe<Array<{ COLUMN_NAME: string }>>(
        `SELECT COLUMN_NAME FROM information_schema.columns WHERE table_name = 'qualities' AND column_name IN ('declaration_text', 'terms_conditions')`
      );
      const existingCols = new Set(cols.map((c) => c.COLUMN_NAME.toLowerCase()));
      if (!existingCols.has('declaration_text')) {
        await this.$executeRawUnsafe('ALTER TABLE `qualities` ADD COLUMN `declaration_text` TEXT NULL');
      }
      if (!existingCols.has('terms_conditions')) {
        await this.$executeRawUnsafe('ALTER TABLE `qualities` ADD COLUMN `terms_conditions` TEXT NULL');
      }
    } catch {
      // Columns already exist or restricted
    }

    // Stock cost used to be stored with no currency marker, so a USD purchase
    // and an INR purchase both landed in `cost_per_carat` and valuation added
    // dollars to rupees. These columns record the currency and the base-currency
    // equivalent. Added here (rather than via a migration) to match how this
    // codebase upgrades existing installations.
    try {
      const stockCols = await this.$queryRawUnsafe<Array<{ COLUMN_NAME: string }>>(
        `SELECT COLUMN_NAME FROM information_schema.columns WHERE table_name = 'stock_packets' AND column_name IN ('cost_currency', 'cost_exchange_rate', 'cost_per_carat_inr', 'total_cost_inr')`
      );
      const present = new Set(stockCols.map((c) => c.COLUMN_NAME.toLowerCase()));
      if (!present.has('cost_currency')) {
        await this.$executeRawUnsafe(
          "ALTER TABLE `stock_packets` ADD COLUMN `cost_currency` ENUM('USD','INR') NOT NULL DEFAULT 'INR'"
        );
      }
      if (!present.has('cost_exchange_rate')) {
        await this.$executeRawUnsafe(
          'ALTER TABLE `stock_packets` ADD COLUMN `cost_exchange_rate` DECIMAL(12,4) NOT NULL DEFAULT 1.0000'
        );
      }
      if (!present.has('cost_per_carat_inr')) {
        await this.$executeRawUnsafe('ALTER TABLE `stock_packets` ADD COLUMN `cost_per_carat_inr` DECIMAL(18,2) NULL');
      }
      if (!present.has('total_cost_inr')) {
        await this.$executeRawUnsafe('ALTER TABLE `stock_packets` ADD COLUMN `total_cost_inr` DECIMAL(18,2) NULL');
      }
    } catch {
      // Columns already exist or the account lacks ALTER rights
    }

    // A line discount used to be folded into less_pct, which made it
    // unrecoverable when the invoice was reopened -- so re-saving an invoice
    // dropped the discount. It now has its own column on both item tables.
    for (const table of ['sale_invoice_items', 'purchase_invoice_items']) {
      try {
        const cols = await this.$queryRawUnsafe<Array<{ COLUMN_NAME: string }>>(
          "SELECT COLUMN_NAME FROM information_schema.columns WHERE table_name = '" + table +
            "' AND column_name = 'discount_pct'",
        );
        if (cols.length === 0) {
          await this.$executeRawUnsafe(
            'ALTER TABLE ' + table + ' ADD COLUMN discount_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00',
          );
        }
      } catch {
        // Column already exists or the account lacks ALTER rights
      }
    }

    // ─── Job Additional Charges table (v1.0.7) ──────────────────
    try {
      const tableCheck = await this.$queryRawUnsafe<Array<{ c: bigint | number }>>(
        "SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'job_additional_charges'",
      );
      if (Number(tableCheck?.[0]?.c ?? 0) === 0) {
        await this.$executeRawUnsafe(`
          CREATE TABLE job_additional_charges (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            job_voucher_id INT UNSIGNED NOT NULL,
            charge_target VARCHAR(20) NOT NULL COMMENT 'CLIENT, VENDOR, or BOTH',
            amount DECIMAL(18,2) NOT NULL DEFAULT 0.00,
            remarks VARCHAR(500) NULL,
            apply_gst TINYINT(1) NOT NULL DEFAULT 1,
            gst_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00,
            created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
            PRIMARY KEY (id),
            INDEX IX_job_additional_charges_voucher (job_voucher_id),
            CONSTRAINT FK_job_additional_charges_voucher FOREIGN KEY (job_voucher_id) REFERENCES job_vouchers(id)
          ) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
        `);
      } else {
        const colCheck = await this.$queryRawUnsafe<Array<{ c: bigint | number }>>(
          "SELECT COUNT(*) AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'job_additional_charges' AND column_name = 'gst_pct'",
        );
        if (Number(colCheck?.[0]?.c ?? 0) === 0) {
          await this.$executeRawUnsafe(
            "ALTER TABLE job_additional_charges ADD COLUMN gst_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00 AFTER apply_gst",
          );
        }
      }
    } catch {
      // Table already exists or permission restricted
    }

    // ─── Job Voucher round_off column (v1.0.7) ─────────────────
    try {
      const roundColCheck = await this.$queryRawUnsafe<Array<{ c: bigint | number }>>(
        "SELECT COUNT(*) AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'job_vouchers' AND column_name = 'round_off'",
      );
      if (Number(roundColCheck?.[0]?.c ?? 0) === 0) {
        await this.$executeRawUnsafe(
          "ALTER TABLE job_vouchers ADD COLUMN round_off DECIMAL(18,2) DEFAULT 0.00 AFTER igst_amount",
        );
      }
    } catch {
      // Column already exists or permission restricted
    }

    // ─── TDS & TCS Columns & State Code 96 (v1.0.8) ──────────────
    try {
      // 1. Accounts TDS/TCS master tax fields
      const accountCols = await this.$queryRawUnsafe<Array<{ COLUMN_NAME: string }>>(
        "SELECT COLUMN_NAME FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'accounts' AND column_name IN ('tds_section', 'tcs_section', 'tds_applicable', 'tcs_applicable')"
      );
      const presentAccountCols = new Set(accountCols.map(c => c.COLUMN_NAME.toLowerCase()));
      if (!presentAccountCols.has('tds_section')) {
        await this.$executeRawUnsafe('ALTER TABLE accounts ADD COLUMN tds_section VARCHAR(10) NULL AFTER tcs_pct');
      }
      if (!presentAccountCols.has('tcs_section')) {
        await this.$executeRawUnsafe('ALTER TABLE accounts ADD COLUMN tcs_section VARCHAR(10) NULL AFTER tds_section');
      }
      if (!presentAccountCols.has('tds_applicable')) {
        await this.$executeRawUnsafe('ALTER TABLE accounts ADD COLUMN tds_applicable TINYINT(1) NOT NULL DEFAULT 0 AFTER tcs_section');
      }
      if (!presentAccountCols.has('tcs_applicable')) {
        await this.$executeRawUnsafe('ALTER TABLE accounts ADD COLUMN tcs_applicable TINYINT(1) NOT NULL DEFAULT 0 AFTER tds_applicable');
      }

      // 2. Job Vouchers Subcontractor/Contractor TDS fields
      const jvCols = await this.$queryRawUnsafe<Array<{ COLUMN_NAME: string }>>(
        "SELECT COLUMN_NAME FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'job_vouchers' AND column_name IN ('contractor_tds_applicable', 'contractor_tds_section', 'contractor_tds_rate', 'contractor_tds_amount')"
      );
      const presentJvCols = new Set(jvCols.map(c => c.COLUMN_NAME.toLowerCase()));
      if (!presentJvCols.has('contractor_tds_applicable')) {
        await this.$executeRawUnsafe('ALTER TABLE job_vouchers ADD COLUMN contractor_tds_applicable TINYINT(1) NOT NULL DEFAULT 0 AFTER net_amount');
      }
      if (!presentJvCols.has('contractor_tds_section')) {
        await this.$executeRawUnsafe("ALTER TABLE job_vouchers ADD COLUMN contractor_tds_section VARCHAR(10) NULL DEFAULT '194C' AFTER contractor_tds_applicable");
      }
      if (!presentJvCols.has('contractor_tds_rate')) {
        await this.$executeRawUnsafe('ALTER TABLE job_vouchers ADD COLUMN contractor_tds_rate DECIMAL(5,2) NULL DEFAULT 0.00 AFTER contractor_tds_section');
      }
      if (!presentJvCols.has('contractor_tds_amount')) {
        await this.$executeRawUnsafe('ALTER TABLE job_vouchers ADD COLUMN contractor_tds_amount DECIMAL(18,2) NULL DEFAULT 0.00 AFTER contractor_tds_rate');
      }

      // 3. Cash & Bank Vouchers TDS Gross Settlement fields
      const cbCols = await this.$queryRawUnsafe<Array<{ COLUMN_NAME: string }>>(
        "SELECT COLUMN_NAME FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_bank_vouchers' AND column_name IN ('tds_applicable', 'tds_section', 'tds_rate', 'tds_amount', 'gross_settlement_amount')"
      );
      const presentCbCols = new Set(cbCols.map(c => c.COLUMN_NAME.toLowerCase()));
      if (!presentCbCols.has('tds_applicable')) {
        await this.$executeRawUnsafe('ALTER TABLE cash_bank_vouchers ADD COLUMN tds_applicable TINYINT(1) NULL DEFAULT 0 AFTER reference_bill_no');
      }
      if (!presentCbCols.has('tds_section')) {
        await this.$executeRawUnsafe('ALTER TABLE cash_bank_vouchers ADD COLUMN tds_section VARCHAR(10) NULL AFTER tds_applicable');
      }
      if (!presentCbCols.has('tds_rate')) {
        await this.$executeRawUnsafe('ALTER TABLE cash_bank_vouchers ADD COLUMN tds_rate DECIMAL(5,2) NULL DEFAULT 0.00 AFTER tds_section');
      }
      if (!presentCbCols.has('tds_amount')) {
        await this.$executeRawUnsafe('ALTER TABLE cash_bank_vouchers ADD COLUMN tds_amount DECIMAL(18,2) NULL DEFAULT 0.00 AFTER tds_rate');
      }
      if (!presentCbCols.has('gross_settlement_amount')) {
        await this.$executeRawUnsafe('ALTER TABLE cash_bank_vouchers ADD COLUMN gross_settlement_amount DECIMAL(18,2) NULL AFTER tds_amount');
      }

      // 4. Ensure GST State Code 96 (Foreign Country) is seeded
      await this.$executeRawUnsafe(
        "INSERT INTO state_codes (state_code, state_name) VALUES ('96', 'Foreign Country') ON DUPLICATE KEY UPDATE state_name = 'Foreign Country'"
      );
    } catch {
      // Columns already exist or restricted in read-only environment
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
