// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Backup & Recovery Service
// Database exports/imports, validation, and retention threshold policy
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject } from '@nestjs/common';
import { PrismaClient, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as bcrypt from 'bcryptjs';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { IBackupSettings, IBackupHistoryEntry, IRestoreResult, DEFAULT_BACKUP_SETTINGS } from '../../../shared/types/backup.types';

const execFileAsync = promisify(execFile);

/**
 * Tables covered by a FULL (all companies) JSON backup and restore.
 * Users, company access and page/module permissions are included together so
 * that a restore never leaves users and their permissions out of step.
 * Deliberately left out (and left untouched by a restore): backup history
 * (it points at files on disk), login sessions, activity / login / error logs
 * and the append-only audit log.
 */
const FULL_BACKUP_MODELS = [
  'company', 'financialYear', 'stateCode', 'hsnCode', 'accountGroup',
  'account', 'brokerProfile', 'quality', 'qualityGstHistory', 'saleInvoice',
  'saleInvoiceItem', 'purchaseInvoice', 'purchaseInvoiceItem', 'challanVoucher',
  'challanItem', 'journalVoucher', 'journalVoucherLine', 'cashBankVoucher',
  'cashBankAllocation', 'jobVoucher', 'jobVoucherItem', 'jobCostEntry',
  'generalLedgerEntry', 'outstandingBill', 'bankReconciliation', 'stockPacket',
  'stockMovement', 'stockReservation', 'stockMedia', 'stockAuditBatch',
  'stockConversion', 'stockConversionOutput',
  'voucherNumberConfig', 'voucherNumberSequence', 'systemSetting',
  'printTemplate', 'permissionTemplate', 'user', 'userCompanyAccess',
  'pagePermission', 'modulePermission', 'loan', 'loanRepayment',
  'notificationRecord', 'appNotification', 'exchangeRateLog', 'reportValidationLog',
  'dashboardWidget', 'userWorkspace',
];

/** Company-wise backup: tables that carry their own `companyId` column. */
const COMPANY_SCOPED_MODELS = [
  'financialYear', 'accountGroup', 'account', 'quality', 'saleInvoice',
  'purchaseInvoice', 'challanVoucher', 'journalVoucher', 'cashBankVoucher',
  'jobVoucher', 'generalLedgerEntry', 'outstandingBill', 'stockPacket',
  'stockAuditBatch', 'stockConversion', 'voucherNumberConfig', 'voucherNumberSequence',
  'systemSetting', 'printTemplate', 'loan', 'notificationRecord', 'appNotification',
  'exchangeRateLog', 'reportValidationLog',
];

/** Company-wise backup: child tables, selected through their parent's `companyId`. */
const COMPANY_CHILD_MODELS: Record<string, string> = {
  brokerProfile: 'account',
  qualityGstHistory: 'quality',
  saleInvoiceItem: 'saleInvoice',
  purchaseInvoiceItem: 'purchaseInvoice',
  challanItem: 'challanVoucher',
  journalVoucherLine: 'journalVoucher',
  cashBankAllocation: 'cashBankVoucher',
  jobVoucherItem: 'jobVoucher',
  jobCostEntry: 'jobVoucher',
  bankReconciliation: 'cashBankVoucher',
  stockMovement: 'stockPacket',
  stockReservation: 'stockPacket',
  stockMedia: 'stockPacket',
  stockConversionOutput: 'stockConversion',
  loanRepayment: 'loan',
};

interface IRuntimeField {
  name: string;
  kind: string;
  type: string;
}

interface IParsedBackup {
  scope: 'FULL' | 'COMPANY';
  companyId: number | null;
  data: Record<string, any[]>;
}

@Injectable()
export class BackupService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  // Retrieve current backup settings
  async getSettings(companyId: number): Promise<IBackupSettings> {
    const defaultPath = path.join(process.env.USERPROFILE || process.env.HOME || '', 'Documents', 'DIAMO_Backups');
    const record = await this.prisma.systemSetting.findFirst({
      where: { companyId, settingKey: 'BACKUP_SETTINGS' },
    });

    if (!record || !record.settingValue) {
      return DEFAULT_BACKUP_SETTINGS(defaultPath);
    }

    return { ...DEFAULT_BACKUP_SETTINGS(defaultPath), ...(record.settingValue as unknown as IBackupSettings) };
  }

  // Save/update backup settings
  async saveSettings(companyId: number, settings: IBackupSettings, userId?: number): Promise<{ message: string }> {
    // Ensure destination folder exists
    if (settings.destinationPath) {
      try {
        fs.mkdirSync(settings.destinationPath, { recursive: true });
      } catch (err) {
        throw new Error(`Failed to create backup storage directory: ${(err as Error).message}`);
      }
    }

    // Preserve existing deletionPasswordHash if not explicitly provided
    const existing = await this.prisma.systemSetting.findFirst({
      where: { companyId, settingKey: 'BACKUP_SETTINGS' },
    });
    const existingSettings = (existing?.settingValue as any) || {};

    const updatedSettings = {
      ...settings,
      deletionPasswordHash: settings.deletionPasswordHash || existingSettings.deletionPasswordHash,
    };

    await this.prisma.systemSetting.upsert({
      where: {
        companyId_settingKey: {
          companyId,
          settingKey: 'BACKUP_SETTINGS',
        },
      },
      update: {
        settingValue: updatedSettings as any,
        updatedBy: userId,
      },
      create: {
        companyId,
        settingKey: 'BACKUP_SETTINGS',
        settingValue: updatedSettings as any,
        category: 'SYSTEM',
        description: 'Database Backup & Recovery configuration settings',
        updatedBy: userId,
      },
    });

    return { message: 'Backup settings updated successfully' };
  }

  /**
   * Parse DATABASE_URL into its parts. The query string (e.g.
   * `?connection_limit=15&pool_timeout=20`) is a Prisma pool option and must
   * not end up in the database name handed to mysqldump / mysql.
   */
  private parseDatabaseUrl(): { user: string; pass: string; host: string; port: string; db: string } | null {
    const raw = process.env.DATABASE_URL || 'mysql://root:@localhost:3307/diamo_erp';
    try {
      const url = new URL(raw);
      const db = decodeURIComponent(url.pathname.replace(/^\//, '').split('/')[0] || '');
      if (!db) return null;
      return {
        user: decodeURIComponent(url.username || 'root'),
        pass: decodeURIComponent(url.password || ''),
        host: url.hostname || 'localhost',
        port: url.port || '3306',
        db,
      };
    } catch {
      return null;
    }
  }

  /** Locate a MySQL client tool: the bundled copy first, then common installs, then PATH. */
  private findMysqlTool(tool: 'mysqldump' | 'mysql'): string {
    const exe = process.platform === 'win32' ? `${tool}.exe` : tool;
    const candidates: string[] = [
      path.join(process.resourcesPath || '', 'bin', 'mysql', 'bin', exe),
      path.join(process.cwd(), 'resources', 'bin', 'mysql', 'bin', exe),
    ];
    const globs = process.platform === 'win32'
      ? [
          `C:\\Program Files\\MySQL\\*\\bin\\${exe}`,
          `C:\\Program Files\\MariaDB*\\bin\\${exe}`,
          `C:\\xampp\\mysql\\bin\\${exe}`,
          `C:\\wamp64\\bin\\mysql\\*\\bin\\${exe}`,
          `C:\\wamp64\\bin\\mariadb\\*\\bin\\${exe}`,
        ]
      : [`/opt/homebrew/bin/${exe}`, `/usr/local/bin/${exe}`, `/usr/bin/${exe}`];

    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
    for (const pattern of globs) {
      const star = pattern.indexOf('*');
      if (star === -1) {
        if (fs.existsSync(pattern)) return pattern;
        continue;
      }
      const sep = process.platform === 'win32' ? '\\' : '/';
      const parent = pattern.slice(0, pattern.lastIndexOf(sep, star));
      const prefix = pattern.slice(pattern.lastIndexOf(sep, star) + 1, star);
      const rest = pattern.slice(pattern.indexOf(sep, star) + 1);
      try {
        for (const entry of fs.readdirSync(parent)) {
          if (!entry.startsWith(prefix)) continue;
          const found = path.join(parent, entry, rest);
          if (fs.existsSync(found)) return found;
        }
      } catch {
        // folder not present
      }
    }
    return exe; // last resort: rely on PATH
  }

  /** MD5 of a backup file (same text-based hashing the history records were written with). */
  private fileChecksum(filePath: string): string {
    const fileContent = fs.readFileSync(filePath, 'utf-8');
    return crypto.createHash('md5').update(fileContent).digest('hex');
  }

  /** Runtime field list of a Prisma model (`saleInvoice` → SaleInvoice fields). */
  private getModelFields(modelKey: string): IRuntimeField[] | null {
    const models = (this.prisma as any)._runtimeDataModel?.models;
    const modelName = modelKey.charAt(0).toUpperCase() + modelKey.slice(1);
    const model = models?.[modelName];
    if (!model || !Array.isArray(model.fields)) return null;
    return model.fields as IRuntimeField[];
  }

  private modelHasField(modelKey: string, field: string): boolean {
    const fields = this.getModelFields(modelKey);
    return !!fields && fields.some((f) => f.name === field);
  }

  /** Turn a Prisma/MySQL error into one readable line (the renderer hides raw Prisma text). */
  private describeDbError(err: unknown): string {
    const message = (err as Error)?.message || String(err);
    const lines = message.split('\n').map((l) => l.trim()).filter(Boolean);
    let last = lines[lines.length - 1] || message;
    last = last.replace(/^Unique constraint failed on the (constraint|fields):?/i, 'a record with the same key already exists:');
    last = last.replace(/Foreign key constraint (failed|violated) on the (field|constraint):?/i, 'linked record missing:');
    return last;
  }

  // Create manual or automatic database dump backup
  async createBackup(
    companyId: number,
    type: 'AUTO' | 'MANUAL' | 'SCHEDULED' | 'COMPANY',
    comments: string,
    userId?: number,
  ): Promise<IBackupHistoryEntry> {
    const startTime = Date.now();
    const settings = await this.getSettings(companyId);
    const destFolder = settings.destinationPath;

    if (type === 'COMPANY' && !companyId) {
      throw new Error('Open a company before running a company-wise backup.');
    }

    fs.mkdirSync(destFolder, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileSuffix = type === 'COMPANY' ? `_company_${companyId}` : '_full';

    // Primary for full backups: native SQL dump. Fallback (and always for company-wise): JSON export.
    let fileName = `diamo_backup_${type.toLowerCase()}${fileSuffix}_${timestamp}.sql`;
    let filePath = path.join(destFolder, fileName);
    let useSqlDump = type !== 'COMPANY';

    if (useSqlDump) {
      const conn = this.parseDatabaseUrl();
      if (conn) {
        const mysqldump = this.findMysqlTool('mysqldump');
        try {
          // execFile with an argument list: no shell, so `&`, spaces or quotes in
          // the path / database name cannot break the command line.
          await execFileAsync(
            mysqldump,
            [
              '-h', conn.host,
              '-P', conn.port,
              '-u', conn.user,
              '--single-transaction',
              '--default-character-set=utf8mb4',
              `--result-file=${filePath}`,
              conn.db,
            ],
            { env: { ...process.env, MYSQL_PWD: conn.pass }, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
          );
          if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
            throw new Error('mysqldump produced an empty file');
          }
        } catch (err) {
          console.warn(`[Backup] mysqldump (${mysqldump}) failed: ${(err as Error).message}. Falling back to JSON export.`);
          try {
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
          } catch {
            // ignore cleanup failure
          }
          useSqlDump = false;
        }
      } else {
        useSqlDump = false;
      }
    }

    if (!useSqlDump) {
      fileName = `diamo_backup_${type.toLowerCase()}${fileSuffix}_${timestamp}.json`;
      filePath = path.join(destFolder, fileName);

      const backupData: Record<string, any> = {
        metadata: {
          version: '2.0',
          createdAt: new Date().toISOString(),
          backupType: type,
          scope: type === 'COMPANY' ? 'COMPANY' : 'FULL',
          companyId: type === 'COMPANY' ? companyId : null,
        },
        data: {},
      };

      if (type === 'COMPANY') {
        const companyRow = await this.prisma.company.findMany({ where: { id: companyId } });
        if (companyRow.length === 0) throw new Error(`Company #${companyId} was not found.`);
        backupData.data.company = companyRow;

        for (const model of COMPANY_SCOPED_MODELS) {
          if (!(this.prisma as any)[model] || !this.modelHasField(model, 'companyId')) continue;
          backupData.data[model] = await (this.prisma as any)[model].findMany({ where: { companyId } });
        }
        for (const [model, parent] of Object.entries(COMPANY_CHILD_MODELS)) {
          if (!(this.prisma as any)[model] || !this.modelHasField(model, parent)) continue;
          backupData.data[model] = await (this.prisma as any)[model].findMany({ where: { [parent]: { companyId } } });
        }
      } else {
        for (const model of FULL_BACKUP_MODELS) {
          if (!(this.prisma as any)[model]) continue;
          backupData.data[model] = await (this.prisma as any)[model].findMany();
        }
      }

      fs.writeFileSync(
        filePath,
        JSON.stringify(backupData, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2),
        'utf-8',
      );
    }

    const md5Checksum = this.fileChecksum(filePath);
    const fileSize = fs.statSync(filePath).size;

    // Save record inside database history
    const record = await this.prisma.backupRecord.create({
      data: {
        backupType: type,
        filePath,
        fileName,
        fileSizeBytes: BigInt(fileSize),
        checksum: md5Checksum,
        status: 'COMPLETED',
        durationMs: Date.now() - startTime,
        initiatedBy: userId,
        remarks: comments ? comments.slice(0, 255) : comments,
      },
    });

    // Run auto-purge based on retention threshold days
    await this.runAutoPurge(companyId);

    return {
      id: String(record.id),
      fileName,
      filePath,
      backupType: type,
      companyId: type === 'COMPANY' ? companyId : null,
      fileSize,
      md5Checksum,
      validationStatus: 'PASSED',
      comments,
      createdAt: record.createdAt.toISOString(),
      createdBy: userId ? String(userId) : 'System',
    };
  }

  /**
   * Restore is destructive (it can replace every company and user), so it needs
   * the Super Admin's password — the same check "Delete All Backups" uses.
   * Accepts the Super Admin's login password, or the Backup Security Password
   * when one has been set.
   */
  private async verifySuperAdminPassword(companyId: number, userId: number | undefined, password: string | undefined, action: string): Promise<void> {
    if (!userId) {
      throw new Error(`Access denied: sign in as the Super Admin to ${action}.`);
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.isSuperAdmin) {
      throw new Error(`Access denied: only the Super Admin can ${action}.`);
    }
    if (!password || password.trim() === '') {
      throw new Error(`Enter the Super Admin password to ${action}.`);
    }

    let isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      try {
        const rec = await this.prisma.systemSetting.findFirst({
          where: { companyId, settingKey: 'BACKUP_SETTINGS' },
        });
        const hash = (rec?.settingValue as any)?.deletionPasswordHash;
        if (hash) isValid = await bcrypt.compare(password, hash);
      } catch {
        // no backup security password configured
      }
    }
    if (!isValid) {
      throw new Error('Incorrect password. Verification failed.');
    }
  }

  // Restore a backup listed in Backup History
  async restoreBackup(companyId: number, backupId: number, userId?: number, password?: string): Promise<IRestoreResult> {
    await this.verifySuperAdminPassword(companyId, userId, password, 'restore a backup');

    const backupRecord = await this.prisma.backupRecord.findUnique({
      where: { id: backupId },
    });

    if (!backupRecord || !fs.existsSync(backupRecord.filePath)) {
      throw new Error('Selected backup file not found or is missing from disk');
    }

    if (backupRecord.checksum && this.fileChecksum(backupRecord.filePath) !== backupRecord.checksum) {
      throw new Error('MD5 checksum verification failed. The backup file is corrupted or modified.');
    }

    return this.restoreFromPath(companyId, backupRecord.filePath, userId);
  }

  /**
   * Restore from any backup file on disk (works on a new / empty database where
   * Backup History does not list the file).
   */
  async restoreFromFile(companyId: number, filePath: string, userId?: number, password?: string): Promise<IRestoreResult> {
    await this.verifySuperAdminPassword(companyId, userId, password, 'restore a backup');

    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error('The selected backup file was not found.');
    }
    const ext = path.extname(filePath).toLowerCase();
    if (ext !== '.json' && ext !== '.sql') {
      throw new Error('Choose a DIAMO backup file (.json or .sql).');
    }

    // If this database knows the file, make sure it hasn't changed since it was written.
    const known = await this.prisma.backupRecord.findFirst({ where: { filePath } });
    if (known?.checksum && this.fileChecksum(filePath) !== known.checksum) {
      throw new Error('MD5 checksum verification failed. The backup file is corrupted or modified.');
    }

    return this.restoreFromPath(companyId, filePath, userId);
  }

  private parseBackupFile(filePath: string): IParsedBackup {
    let parsed: any;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new Error(`The backup file could not be read as JSON: ${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.data || typeof parsed.data !== 'object') {
      throw new Error('This file is not a DIAMO backup (no data section found).');
    }
    const meta = parsed.metadata || {};
    const scope: 'FULL' | 'COMPANY' = meta.scope === 'COMPANY' || meta.backupType === 'COMPANY' ? 'COMPANY' : 'FULL';
    const companyId = scope === 'COMPANY' ? Number(meta.companyId) : null;
    if (scope === 'COMPANY' && (!companyId || !Number.isFinite(companyId))) {
      throw new Error('This company-wise backup does not say which company it belongs to.');
    }

    const allowed = scope === 'COMPANY'
      ? new Set(['company', ...COMPANY_SCOPED_MODELS, ...Object.keys(COMPANY_CHILD_MODELS)])
      : new Set(FULL_BACKUP_MODELS);
    const data: Record<string, any[]> = {};
    for (const [model, rows] of Object.entries(parsed.data)) {
      if (!allowed.has(model) || !Array.isArray(rows)) continue;
      if (!this.getModelFields(model)) continue;
      data[model] = rows as any[];
    }
    if (Object.keys(data).length === 0) {
      throw new Error('This backup file contains no tables that can be restored.');
    }

    if (scope === 'COMPANY') {
      const companyRows = data.company || [];
      if (companyRows.length !== 1 || Number(companyRows[0].id) !== companyId) {
        throw new Error('This company-wise backup does not contain its company record.');
      }
      for (const model of COMPANY_SCOPED_MODELS) {
        for (const row of data[model] || []) {
          if (Number(row.companyId) !== companyId) {
            throw new Error(`This company-wise backup contains ${model} records of another company.`);
          }
        }
      }
    }

    return { scope, companyId, data };
  }

  /** Map one backed-up row to a create input using the model's field types. */
  private toCreateInput(fields: IRuntimeField[], row: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const field of fields) {
      if (field.kind !== 'scalar' && field.kind !== 'enum') continue;
      if (!(field.name in row)) continue;
      const value = row[field.name];
      if (value === null || value === undefined) {
        // Json columns need DbNull; a plain null is rejected by Prisma.
        out[field.name] = field.type === 'Json' ? Prisma.DbNull : null;
        continue;
      }
      switch (field.type) {
        case 'DateTime': {
          const d = new Date(value);
          if (isNaN(d.getTime())) throw new Error(`invalid date "${value}" in field ${field.name}`);
          out[field.name] = d;
          break;
        }
        case 'BigInt':
          out[field.name] = BigInt(value);
          break;
        case 'Decimal':
          out[field.name] = String(value);
          break;
        default:
          out[field.name] = value;
      }
    }
    return out;
  }

  private async restoreFromPath(companyId: number, filePath: string, userId?: number): Promise<IRestoreResult> {
    const fileName = path.basename(filePath);
    const isSql = path.extname(filePath).toLowerCase() === '.sql';

    // Validate the file before touching anything.
    const parsed = isSql ? null : this.parseBackupFile(filePath);
    if (isSql && fs.statSync(filePath).size === 0) {
      throw new Error('This SQL backup file is empty and cannot be restored.');
    }

    // Safety checkpoint of the current state before restoring.
    try {
      await this.createBackup(companyId, 'AUTO', `Auto-checkpoint before restoring: ${fileName}`, userId);
    } catch (err) {
      throw new Error(`Restore cancelled: the safety checkpoint backup could not be created (${this.describeDbError(err)}).`);
    }

    if (isSql) {
      await this.runSqlImport(filePath);
      return { message: `Database restored from ${fileName}.`, scope: 'FULL', companyId: null, tables: 0, rows: 0 };
    }

    const { tables, rows } = await this.restoreJson(parsed!);
    const scopeLabel = parsed!.scope === 'COMPANY' ? `company #${parsed!.companyId}` : 'all companies and users';
    return {
      message: `Restored ${rows} records in ${tables} tables (${scopeLabel}) from ${fileName}.`,
      scope: parsed!.scope,
      companyId: parsed!.companyId,
      tables,
      rows,
    };
  }

  private async runSqlImport(filePath: string): Promise<void> {
    const conn = this.parseDatabaseUrl();
    if (!conn) throw new Error('Failed to parse database connection URL for SQL restore');
    const mysql = this.findMysqlTool('mysql');

    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        mysql,
        ['-h', conn.host, '-P', conn.port, '-u', conn.user, '--default-character-set=utf8mb4', conn.db],
        { env: { ...process.env, MYSQL_PWD: conn.pass }, windowsHide: true },
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', (err) => {
        reject(new Error(`The MySQL client (${mysql}) could not be started: ${err.message}. Restore a .json backup instead.`));
      });
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`SQL restore failed: ${stderr.trim().split('\n').pop() || `mysql exited with code ${code}`}`));
      });
      const input = fs.createReadStream(filePath);
      input.on('error', (err) => reject(err));
      input.pipe(child.stdin);
    });
  }

  /**
   * Replace the data covered by a JSON backup.
   * - Runs on a separate Prisma client without the app's middleware, so the
   *   financial-year lock check and audit logging don't block or pollute the
   *   restore (a closed FY in the current data used to make restores fail).
   * - No skipDuplicates: a conflicting row fails the whole restore (rolled back)
   *   instead of being dropped silently.
   */
  private async restoreJson(backup: IParsedBackup): Promise<{ tables: number; rows: number }> {
    const client = new PrismaClient({ log: ['error'] });
    let tables = 0;
    let rows = 0;
    const models = Object.keys(backup.data);

    try {
      await client.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
        try {
          // 1. Remove the data the backup replaces.
          if (backup.scope === 'FULL') {
            for (const model of models) {
              await (tx as any)[model].deleteMany({});
            }
          } else {
            const cid = backup.companyId!;
            // children first (they are found through their parent's company)
            for (const [model, parent] of Object.entries(COMPANY_CHILD_MODELS)) {
              if (!models.includes(model)) continue;
              await (tx as any)[model].deleteMany({ where: { [parent]: { companyId: cid } } });
            }
            for (const model of COMPANY_SCOPED_MODELS) {
              if (!models.includes(model)) continue;
              await (tx as any)[model].deleteMany({ where: { companyId: cid } });
            }
            await tx.company.deleteMany({ where: { id: cid } });
          }

          // 2. Re-insert the backed-up rows.
          for (const model of models) {
            const list = backup.data[model];
            if (!list.length) continue;
            const fields = this.getModelFields(model)!;
            let input: Record<string, any>[];
            try {
              input = list.map((r) => this.toCreateInput(fields, r));
            } catch (err) {
              throw new Error(`Restore failed in table "${model}": ${(err as Error).message}`);
            }
            const CHUNK_SIZE = 500;
            for (let i = 0; i < input.length; i += CHUNK_SIZE) {
              try {
                await (tx as any)[model].createMany({ data: input.slice(i, i + CHUNK_SIZE) });
              } catch (err) {
                console.error(`[Backup] Restore of ${model} failed:`, err);
                throw new Error(`Restore failed in table "${model}": ${this.describeDbError(err)}`);
              }
            }
            tables++;
            rows += input.length;
          }
        } finally {
          await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
        }
      }, {
        // Real databases take longer than the old 60 s limit.
        timeout: 30 * 60 * 1000,
        maxWait: 30000,
      });
    } finally {
      await client.$disconnect().catch(() => undefined);
    }

    return { tables, rows };
  }

  // Read list of backup history logs
  async getBackupHistory(_companyId: number): Promise<IBackupHistoryEntry[]> {
    const records = await this.prisma.backupRecord.findMany({
      orderBy: { createdAt: 'desc' },
    });

    return records.map((r) => {
      // Validate checksum on the fly to verify integrity
      let integrity: 'PASSED' | 'FAILED' = 'FAILED';
      try {
        if (fs.existsSync(r.filePath)) {
          if (this.fileChecksum(r.filePath) === r.checksum) integrity = 'PASSED';
        }
      } catch {
        integrity = 'FAILED';
      }

      return {
        id: String(r.id),
        fileName: r.fileName,
        filePath: r.filePath,
        backupType: r.backupType as any,
        companyId: null,
        fileSize: Number(r.fileSizeBytes || 0),
        md5Checksum: r.checksum || '',
        validationStatus: integrity,
        comments: r.remarks || '',
        createdAt: r.createdAt.toISOString(),
        createdBy: r.initiatedBy ? String(r.initiatedBy) : 'System',
      };
    });
  }

  // Delete all backup files from storage folder and clear database table (Super Admin Only with Custom Password Verification)
  async deleteAllBackupRecords(companyId: number, password?: string, userId?: number): Promise<{ message: string; deletedCount: number }> {
    await this.verifySuperAdminPassword(companyId, userId, password, 'delete all backup files');

    const records = await this.prisma.backupRecord.findMany();
    let deletedCount = 0;

    for (const record of records) {
      try {
        if (fs.existsSync(record.filePath)) {
          fs.unlinkSync(record.filePath);
        }
      } catch (err) {
        console.error(`Failed to delete file ${record.filePath}:`, err);
      }
      deletedCount++;
    }

    // Clear all records from database table
    await this.prisma.backupRecord.deleteMany();

    // Also empty physical backup folder of any stray .json/.sql files
    try {
      const settings = await this.getSettings(companyId);
      const backupDir = settings.destinationPath || path.join(process.cwd(), 'backups');
      if (fs.existsSync(backupDir)) {
        const files = fs.readdirSync(backupDir);
        for (const file of files) {
          if (file.endsWith('.sql') || file.endsWith('.json')) {
            try {
              fs.unlinkSync(path.join(backupDir, file));
            } catch (e) {
              console.error(`Failed to clean stray file ${file}:`, e);
            }
          }
        }
      }
    } catch (err) {
      console.error('Failed to clean backup directory:', err);
    }

    return { message: 'All backup files removed and folder emptied successfully.', deletedCount };
  }

  // Delete a specific backup file
  async deleteBackupRecord(backupId: number): Promise<{ message: string }> {
    const record = await this.prisma.backupRecord.findUnique({
      where: { id: backupId },
    });

    if (record) {
      try {
        if (fs.existsSync(record.filePath)) {
          fs.unlinkSync(record.filePath);
        }
      } catch (err) {
        console.error(`Failed to delete physical file: ${(err as Error).message}`);
      }

      await this.prisma.backupRecord.delete({
        where: { id: backupId },
      });
    }

    return { message: 'Backup record deleted successfully' };
  }

  // Auto-purging backup logs older than configured retention threshold
  private async runAutoPurge(companyId: number): Promise<void> {
    const settings = await this.getSettings(companyId);
    const thresholdDays = settings.retentionDays || 15;
    const thresholdDate = new Date();
    thresholdDate.setDate(thresholdDate.getDate() - thresholdDays);

    const oldBackups = await this.prisma.backupRecord.findMany({
      where: {
        createdAt: { lt: thresholdDate },
      },
    });

    for (const record of oldBackups) {
      try {
        if (fs.existsSync(record.filePath)) {
          fs.unlinkSync(record.filePath);
        }
      } catch (err) {
        console.error(`Auto-purge failed to delete physical file at ${record.filePath}: ${(err as Error).message}`);
      }

      await this.prisma.backupRecord.delete({
        where: { id: record.id },
      });
    }
  }
}
