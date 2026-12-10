// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Database Health & Diagnostics Service
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject } from '@nestjs/common';
import { session } from 'electron';
import { PrismaService } from '../../database/prisma.service';
import os from 'os';
import fs from 'fs';
import path from 'path';

interface ICpuSnapshot {
  idle: number;
  total: number;
}

@Injectable()
export class HealthService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  private lastCpuSnapshot: ICpuSnapshot | null = null;

  private takeCpuSnapshot(): ICpuSnapshot {
    let idle = 0;
    let total = 0;
    for (const cpu of os.cpus()) {
      const t = cpu.times;
      idle += t.idle;
      total += t.user + t.nice + t.sys + t.irq + t.idle;
    }
    return { idle, total };
  }

  /**
   * CPU busy % from os.cpus() time deltas (os.loadavg() is always 0 on Windows).
   * Uses the previous call as the baseline; on the first call it samples 250 ms.
   */
  private async getCpuUsagePct(): Promise<number | null> {
    try {
      let previous = this.lastCpuSnapshot;
      if (!previous) {
        previous = this.takeCpuSnapshot();
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const current = this.takeCpuSnapshot();
      this.lastCpuSnapshot = current;
      const totalDelta = current.total - previous.total;
      const idleDelta = current.idle - previous.idle;
      if (totalDelta <= 0) return null;
      return parseFloat((((totalDelta - idleDelta) / totalDelta) * 100).toFixed(1));
    } catch {
      return null;
    }
  }

  /** Free / total space of the drive holding the app's data (null when it can't be read). */
  private async getDiskSpace(): Promise<{ diskFreeGb: number | null; diskTotalGb: number | null; diskPath: string }> {
    const diskPath = process.env.APPDATA || os.homedir();
    try {
      const stats = await fs.promises.statfs(diskPath);
      const toGb = (blocks: number) => parseFloat(((blocks * stats.bsize) / (1024 * 1024 * 1024)).toFixed(1));
      return { diskFreeGb: toGb(stats.bavail), diskTotalGb: toGb(stats.blocks), diskPath: path.parse(diskPath).root || diskPath };
    } catch (err) {
      console.warn('Failed to read disk space:', err);
      return { diskFreeGb: null, diskTotalGb: null, diskPath };
    }
  }

  // Connection diagnostics and database storage sizes
  async getHealthStatus(_companyId: number) {
    // 1. Measure Latency
    const start = Date.now();
    await this.prisma.$executeRawUnsafe('SELECT 1');
    const dbLatencyMs = Date.now() - start;

    // 2. Fetch MySQL Metadata
    let mysqlVersion: string | null = null;
    let databaseName: string | null = null;
    let dbSizeMb: number | null = null;
    let tableCount: number | null = null;
    let totalRecords: number | null = null;

    try {
      const verResult: any = await this.prisma.$queryRawUnsafe('SELECT VERSION() as ver');
      mysqlVersion = verResult[0]?.ver || null;

      const dbNameResult: any = await this.prisma.$queryRawUnsafe('SELECT DATABASE() as db');
      databaseName = dbNameResult[0]?.db || null;

      const storageResult: any = await this.prisma.$queryRawUnsafe(
        `SELECT COUNT(table_name) as tbl_count,
                SUM(data_length + index_length) as total_size,
                SUM(table_rows) as row_count
         FROM information_schema.tables
         WHERE table_schema = DATABASE()`,
      );
      if (storageResult && storageResult[0]) {
        tableCount = Number(storageResult[0].tbl_count) || 0;
        const totalSize = Number(storageResult[0].total_size) || 0;
        dbSizeMb = parseFloat((totalSize / (1024 * 1024)).toFixed(2));
        totalRecords = Number(storageResult[0].row_count) || 0;
      }
    } catch (err) {
      console.error('Failed to query database stats:', err);
    }

    // 3. Workstation Resource Usage
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const ramUsagePct = parseFloat(((totalMem - freeMem) / totalMem * 100).toFixed(1));
    const totalRamGb = parseFloat((totalMem / (1024 * 1024 * 1024)).toFixed(1));
    const freeRamGb = parseFloat((freeMem / (1024 * 1024 * 1024)).toFixed(1));

    const cpuUsagePct = await this.getCpuUsagePct();
    const { diskFreeGb, diskTotalGb, diskPath } = await this.getDiskSpace();
    const diskFreeRatio = diskFreeGb !== null && diskTotalGb ? diskFreeGb / diskTotalGb : null;

    // Overall health rating (unknown values are not counted)
    let statusRating: 'EXCELLENT' | 'GOOD' | 'WARNING' | 'CRITICAL' = 'EXCELLENT';
    if (dbLatencyMs > 250 || (cpuUsagePct !== null && cpuUsagePct > 90) || (diskFreeRatio !== null && diskFreeRatio < 0.1)) {
      statusRating = 'WARNING';
    }
    if (dbLatencyMs > 800 || (diskFreeRatio !== null && diskFreeRatio < 0.05)) {
      statusRating = 'CRITICAL';
    }

    return {
      statusRating,
      database: {
        connectionState: 'CONNECTED',
        dbLatencyMs,
        mysqlVersion,
        databaseName,
        dbSizeMb,
        tableCount,
        totalRecords,
      },
      system: {
        cpuUsagePct,
        ramUsagePct,
        totalRamGb,
        freeRamGb,
        diskFreeGb,
        diskTotalGb,
        diskPath,
      },
      lastRefresh: new Date().toISOString(),
    };
  }

  // Database structure integrity tests
  async checkIntegrity() {
    const checks = [];
    const tables: [string, string][] = [
      ['companies', 'Companies Table Schema'],
      ['users', 'Users Table Schema'],
      ['audit_logs', 'Audit Log Table Schema'],
    ];

    for (const [table, label] of tables) {
      try {
        await this.prisma.$queryRawUnsafe(`SELECT 1 FROM \`${table}\` LIMIT 1`);
        checks.push({ test: label, status: 'PASSED', message: 'Table is active and healthy.' });
      } catch (e) {
        checks.push({ test: label, status: 'FAILED', message: `Table missing or inaccessible: ${(e as Error).message.split('\n').pop()}` });
      }
    }

    return checks;
  }

  // Diagnostics wizard runner
  async runDiagnosticsWizard(companyId: number) {
    const reports: any[] = [];

    // Check 1: Write access to the temp folder the app uses (print previews)
    try {
      const tempPath = path.join(os.tmpdir(), `diamo_diag_test_${Date.now()}.txt`);
      fs.writeFileSync(tempPath, 'DIAMO ERP DIAGNOSTICS TEST WRITE');
      fs.unlinkSync(tempPath);
      reports.push({ check: 'File Write Permissions', status: 'PASSED', details: `Temp folder is writable: ${os.tmpdir()}` });
    } catch (err) {
      reports.push({ check: 'File Write Permissions', status: 'FAILED', details: `Cannot write to ${os.tmpdir()}: ${(err as Error).message}` });
    }

    // Check 2: Database health check query
    try {
      await this.prisma.$executeRawUnsafe('SELECT 1');
      reports.push({ check: 'Database State Connection', status: 'PASSED', details: 'Local MySQL connection responding normally.' });
    } catch (err) {
      reports.push({ check: 'Database State Connection', status: 'FAILED', details: 'MySQL connection timed out or database is offline.' });
    }

    // Check 3: Check backup target directory access
    try {
      const backupSetting = await this.prisma.systemSetting.findFirst({
        where: { companyId, settingKey: 'BACKUP_SETTINGS' },
      });
      if (backupSetting && backupSetting.settingValue) {
        const dest = (backupSetting.settingValue as any).destinationPath;
        if (dest && fs.existsSync(dest)) {
          reports.push({ check: 'Backup Target Directory', status: 'PASSED', details: `Backup target directory is accessible: ${dest}` });
        } else {
          reports.push({ check: 'Backup Target Directory', status: 'WARNING', details: `Target directory path does not exist or permission is restricted.` });
        }
      } else {
        reports.push({ check: 'Backup Target Directory', status: 'WARNING', details: 'Backup configurations are not initialized.' });
      }
    } catch (err) {
      reports.push({ check: 'Backup Target Directory', status: 'FAILED', details: 'Failed to query backup configurations.' });
    }

    return reports;
  }

  // Optimize and rebuild every table of the DIAMO database
  async optimizeDatabase(_companyId: number) {
    const tableRows: any[] = await this.prisma.$queryRawUnsafe(
      `SELECT table_name AS tbl FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
    );
    const tablesToOptimize = tableRows
      .map((r) => String(r.tbl ?? r.TBL ?? r.table_name ?? r.TABLE_NAME ?? ''))
      .filter((t) => t && /^[A-Za-z0-9_]+$/.test(t));

    const results = [];
    for (const table of tablesToOptimize) {
      try {
        await this.prisma.$executeRawUnsafe(`OPTIMIZE TABLE \`${table}\``);
        results.push({ table, status: 'OPTIMIZED', details: 'Table indexes rebuilt and space defragmented.' });
      } catch (err) {
        // Fallback for tables that don't support OPTIMIZE directly
        try {
          await this.prisma.$executeRawUnsafe(`ANALYZE TABLE \`${table}\``);
          results.push({ table, status: 'ANALYZED', details: 'Query optimizer index statistics updated.' });
        } catch (e) {
          results.push({ table, status: 'FAILED', details: `Failed to run maintenance: ${err instanceof Error ? err.message : 'Unknown error'}` });
        }
      }
    }
    return results;
  }

  /**
   * Clear caches that actually exist: the renderer's HTTP / code cache
   * (Electron session) and leftover print-preview temp files.
   */
  async clearSystemCache() {
    const cleared: string[] = [];
    try {
      const ses = session?.defaultSession;
      if (ses) {
        const before = await ses.getCacheSize();
        await ses.clearCache();
        await ses.clearCodeCaches({});
        cleared.push(`browser cache (${(before / (1024 * 1024)).toFixed(1)} MB)`);
      }
    } catch (err) {
      console.warn('Failed to clear Electron cache:', err);
    }

    let tempFiles = 0;
    try {
      for (const file of fs.readdirSync(os.tmpdir())) {
        if (!file.startsWith('diamo_temp_print_') && !file.startsWith('diamo_diag_test_')) continue;
        try {
          fs.unlinkSync(path.join(os.tmpdir(), file));
          tempFiles++;
        } catch {
          // file in use
        }
      }
    } catch {
      // temp folder not readable
    }
    cleared.push(`${tempFiles} temporary print file${tempFiles === 1 ? '' : 's'}`);

    return { success: true, message: `Cleared ${cleared.join(' and ')}.` };
  }

  // Phase 16: Comprehensive Data Integrity Audit
  async runDataIntegrityAudit(companyId: number) {
    const findings: any[] = [];
    const cid = Number(companyId);
    const money = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    // A check that errors is reported as FAILED instead of being hidden.
    const runCheck = async (category: string, title: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        console.error(`${title} check error:`, err);
        const msg = ((err as Error)?.message || String(err)).split('\n').filter(Boolean).pop();
        findings.push({ category, severity: 'FAILED', title: `${title}: check could not run`, details: msg, fixable: false });
      }
    };

    // 1. Every voucher's ledger postings must balance (Dr = Cr per voucher)
    await runCheck('LEDGER_INTEGRITY', 'Voucher Double-Entry Balance', async () => {
      const imbalanced: any[] = await this.prisma.$queryRawUnsafe(
        `SELECT source_voucher_type AS vtype, source_voucher_id AS vid,
                MAX(source_bill_number) AS bill,
                SUM(CASE WHEN debit_credit_type = 'DEBIT' THEN amount ELSE 0 END) AS dr,
                SUM(CASE WHEN debit_credit_type = 'CREDIT' THEN amount ELSE 0 END) AS cr
         FROM general_ledger_entries
         WHERE company_id = ?
         GROUP BY source_voucher_type, source_voucher_id
         HAVING ABS(SUM(CASE WHEN debit_credit_type = 'DEBIT' THEN amount ELSE 0 END)
                  - SUM(CASE WHEN debit_credit_type = 'CREDIT' THEN amount ELSE 0 END)) > 0.01`,
        cid,
      );
      if (imbalanced.length > 0) {
        const examples = imbalanced.slice(0, 5).map((r) =>
          `${r.bill || `${r.vtype} #${r.vid}`} (Dr ${money(Number(r.dr))} / Cr ${money(Number(r.cr))})`).join('; ');
        findings.push({
          category: 'LEDGER_INTEGRITY',
          severity: 'HIGH',
          title: 'Unbalanced voucher postings',
          details: `${imbalanced.length} voucher(s) post unequal debit and credit: ${examples}${imbalanced.length > 5 ? '; …' : ''}. Open and re-save or correct these vouchers.`,
          fixable: false,
        });
      } else {
        findings.push({
          category: 'LEDGER_INTEGRITY',
          severity: 'HEALTHY',
          title: 'Voucher Double-Entry Balance',
          details: 'Every voucher in the general ledger has equal debit and credit totals.',
          fixable: false,
        });
      }
    });

    // 2. Trial Balance including opening balances
    await runCheck('TRIAL_BALANCE', 'Trial Balance (with opening balances)', async () => {
      const gl: any[] = await this.prisma.$queryRawUnsafe(
        `SELECT SUM(CASE WHEN debit_credit_type = 'DEBIT' THEN amount ELSE 0 END) AS dr,
                SUM(CASE WHEN debit_credit_type = 'CREDIT' THEN amount ELSE 0 END) AS cr
         FROM general_ledger_entries WHERE company_id = ?`,
        cid,
      );
      const op: any[] = await this.prisma.$queryRawUnsafe(
        `SELECT SUM(CASE WHEN opening_balance_type = 'CREDIT' THEN 0 ELSE opening_balance_amount END) AS op_dr,
                SUM(CASE WHEN opening_balance_type = 'CREDIT' THEN opening_balance_amount ELSE 0 END) AS op_cr
         FROM accounts WHERE company_id = ? AND is_deleted = false`,
        cid,
      );
      const glDr = Number(gl[0]?.dr || 0);
      const glCr = Number(gl[0]?.cr || 0);
      const opDr = Number(op[0]?.op_dr || 0);
      const opCr = Number(op[0]?.op_cr || 0);
      const totalDr = Math.round((glDr + opDr) * 100) / 100;
      const totalCr = Math.round((glCr + opCr) * 100) / 100;
      const diff = Math.round((totalDr - totalCr) * 100) / 100;
      const openingDiff = Math.round((opDr - opCr) * 100) / 100;

      if (Math.abs(diff) > 0.01) {
        findings.push({
          category: 'TRIAL_BALANCE',
          severity: 'HIGH',
          title: 'Trial Balance does not tally',
          details: `Debit ${money(totalDr)} vs Credit ${money(totalCr)} — difference ${money(Math.abs(diff))}.` +
            (Math.abs(openingDiff) > 0.01
              ? ` Opening balances alone differ by ${money(Math.abs(openingDiff))} (Dr ${money(opDr)} / Cr ${money(opCr)}).`
              : ''),
          fixable: false,
        });
      } else {
        findings.push({
          category: 'TRIAL_BALANCE',
          severity: 'HEALTHY',
          title: 'Trial Balance (with opening balances)',
          details: `Debit ${money(totalDr)} = Credit ${money(totalCr)}.`,
          fixable: false,
        });
      }
    });

    // 3. Diamond stock packets
    await runCheck('STOCK_INTEGRITY', 'Stock Packet Register', async () => {
      const stock: any[] = await this.prisma.$queryRawUnsafe(
        `SELECT COUNT(id) AS packets, SUM(carat_weight) AS carats,
                SUM(CASE WHEN carat_weight <= 0 THEN 1 ELSE 0 END) AS bad_weight
         FROM stock_packets
         WHERE company_id = ? AND is_deleted = false AND current_status <> 'ARCHIVED'`,
        cid,
      );
      const packets = Number(stock[0]?.packets || 0);
      const carats = Number(stock[0]?.carats || 0);
      const badWeight = Number(stock[0]?.bad_weight || 0);
      findings.push({
        category: 'STOCK_INTEGRITY',
        severity: badWeight > 0 ? 'MEDIUM' : 'HEALTHY',
        title: badWeight > 0 ? 'Stock packets with zero or negative carat weight' : 'Stock Packet Register',
        details: `${packets} active packet(s) totalling ${carats.toFixed(3)} ct.` +
          (badWeight > 0 ? ` ${badWeight} packet(s) have a carat weight of 0 or less.` : ''),
        fixable: false,
      });
    });

    // 4. Outstanding bills: outstanding = original − allocated
    await runCheck('OUTSTANDING_INTEGRITY', 'Outstanding Bill Balances', async () => {
      const rows: any[] = await this.prisma.$queryRawUnsafe(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN ABS(outstanding_amount - (original_amount - allocated_amount)) > 0.01 THEN 1 ELSE 0 END) AS mismatched
         FROM outstanding_bills WHERE company_id = ?`,
        cid,
      );
      // Sale and purchase invoices keep their own outstanding amount: it must stay between 0 and the bill total.
      let invTotal = 0;
      let invBad = 0;
      for (const table of ['sale_invoices', 'purchase_invoices']) {
        const inv: any[] = await this.prisma.$queryRawUnsafe(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN outstanding_amount < -0.01 OR outstanding_amount > ABS(net_amount) + 0.01 THEN 1 ELSE 0 END) AS bad
           FROM ${table} WHERE company_id = ? AND is_deleted = false`,
          cid,
        );
        invTotal += Number(inv[0]?.total || 0);
        invBad += Number(inv[0]?.bad || 0);
      }
      const total = Number(rows[0]?.total || 0) + invTotal;
      const mismatched = Number(rows[0]?.mismatched || 0) + invBad;
      findings.push({
        category: 'OUTSTANDING_INTEGRITY',
        severity: mismatched > 0 ? 'MEDIUM' : 'HEALTHY',
        title: mismatched > 0 ? 'Outstanding bill balances out of step' : 'Outstanding Bill Balances',
        details: mismatched > 0
          ? `${mismatched} of ${total} bill(s) show an outstanding amount different from original minus allocated.`
          : `${total} bill(s) checked: outstanding = original − allocated on every bill.`,
        fixable: false,
      });
    });

    // 5. Zero-amount ledger rows (safe to remove)
    await runCheck('ZERO_AMOUNT_GL', 'Zero-amount Ledger Rows', async () => {
      const rows: any[] = await this.prisma.$queryRawUnsafe(
        `SELECT COUNT(*) AS cnt FROM general_ledger_entries WHERE company_id = ? AND amount = 0`,
        cid,
      );
      const cnt = Number(rows[0]?.cnt || 0);
      if (cnt > 0) {
        findings.push({
          category: 'ZERO_AMOUNT_GL',
          severity: 'LOW',
          title: 'Zero-amount ledger rows',
          details: `${cnt} general ledger row(s) have an amount of 0. They do not change any balance and can be removed.`,
          fixable: true,
        });
      }
    });

    return {
      companyId,
      auditedAt: new Date().toISOString(),
      findings,
      issueCount: findings.filter((f) => f.severity !== 'HEALTHY').length,
    };
  }

  // Phase 16: Safe Data Repair Workflow (only repairs that cannot change any balance)
  async applyDataRepair(companyId: number, repairCategory: string) {
    try {
      if (repairCategory !== 'ZERO_AMOUNT_GL') {
        return {
          success: false,
          error: 'No automatic repair is available for this finding. Correct the listed records manually.',
        };
      }
      const removed = await this.prisma.$executeRawUnsafe(
        `DELETE FROM general_ledger_entries WHERE company_id = ? AND amount = 0`,
        Number(companyId),
      );
      return {
        success: true,
        message: `Removed ${removed} zero-amount ledger row(s).`,
      };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Data repair operation failed.',
      };
    }
  }
}
