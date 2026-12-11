// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — IPC Handler Registration
// ═══════════════════════════════════════════════════════════════

import net from 'net';
import { IpcMain, BrowserWindow, dialog, app } from 'electron';
import { INestApplicationContext } from '@nestjs/common';
import { AuthController } from '../backend/modules/auth/auth.controller';
import { CompanyController } from '../backend/modules/company/company.controller';
import { FinancialYearController } from '../backend/modules/financial-year/fy.controller';
import { AccountGroupController } from '../backend/modules/account-group/account-group.controller';
import { AccountController } from '../backend/modules/account/account.controller';
import { BrokerController } from '../backend/modules/broker/broker.controller';
import { QualityController } from '../backend/modules/quality/quality.controller';
import { StockController } from '../backend/modules/stock/stock.controller';
import { StockConversionController } from '../backend/modules/stock/stock-conversion.controller';
import { InvoiceController } from '../backend/modules/invoice/invoice.controller';
import { ChallanController } from '../backend/modules/challan/challan.controller';
import { JobController } from '../backend/modules/job/job.controller';
import { JournalController } from '../backend/modules/journal/journal.controller';
import { CashBankController } from '../backend/modules/cashbank/cashbank.controller';
import { LoanController } from '../backend/modules/loan/loan.controller';
import { ReportController } from '../backend/modules/report/report.controller';
import { ReportValidationController } from '../backend/modules/report-validation/report-validation.controller';
import { PrintTemplateController } from '../backend/modules/print-template/print-template.controller';
import { BackupController } from '../backend/modules/backup/backup.controller';
import { PreferencesController } from '../backend/modules/preferences/preferences.controller';
import { AuditController } from '../backend/modules/audit/audit.controller';
import { HealthController } from '../backend/modules/system-health/health.controller';
import { LicenseController } from '../backend/modules/system-license/license.controller';
import { SuperAdminController } from '../backend/modules/super-admin/super-admin.controller';
import { DashboardController } from '../backend/modules/dashboard/dashboard.controller';
import { BackupService } from '../backend/modules/backup/backup.service';
import { NotificationController } from '../backend/modules/notification/notification.controller';
import { UserWorkspaceController } from '../backend/modules/user-workspace/workspace.controller';
import { ExchangeRateController } from '../backend/modules/exchange-rate/exchange-rate.controller';
import { loadDatabaseConfig, saveDatabaseConfig, IDatabaseConfig, getDatabaseConfigLoadError } from './mysql-manager';
import { discoverHostsOnLan, getLastDiscoveredHosts } from './lan-discovery';
import { IpcAccessGuard } from './ipc-access-guard';
import { getLanCredentials } from './db-bootstrap';
import { registerDeveloperResetIpc } from './developer-reset';
import {
  approveExportFolder,
  canOpenExportedFile,
  ensureFolderAllowed,
  resolveExportDir,
  validateExportFileName,
} from './export-folders';
import { publishUpdateToLan, getLanUpdateStatus, findLocalInstaller } from './lan-update-server';
import { serializeForIpc } from '../backend/utils/serialize-for-ipc';
import { PrismaService } from '../backend/database/prisma.service';
import type { IApiResponse } from '../shared/types/common.types';

/**
 * Central access guard (USR-01 / USR-02): who is signed in on each window,
 * which companies they may use and which actions were unticked for them.
 * Created once the NestJS context (and Prisma) exists.
 */
let accessGuard: IpcAccessGuard | null = null;
let guardPrisma: PrismaService | null = null;

export function getAccessGuard(): IpcAccessGuard | null {
  return accessGuard;
}

/** Admin channels that change who may do what — cached permissions must be reloaded. */
const PERMISSION_CHANGING_CHANNELS = new Set([
  'admin:create-user',
  'admin:update-user',
  'admin:toggle-user-lock',
  'admin:toggle-user-status',
  'admin:delete-user',
  'admin:save-user-permissions',
  'admin:copy-user-permissions',
  'admin:save-user-module-permissions',
  'company:create',
  'company:delete',
]);

/** Run the access guard for a channel registered with ipcMain.handle directly. */
async function guardDirectCall(
  channel: string,
  event: Electron.IpcMainInvokeEvent,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any,
): Promise<{ success: false; error: string } | null> {
  if (!accessGuard) return null;
  try {
    const denied = await accessGuard.check(channel, event.sender.id, [payload]);
    return denied ? { success: false, error: denied } : null;
  } catch (err) {
    console.error(`[IPC] Access check failed for ${channel}:`, err);
    return { success: false, error: 'Could not verify your permissions. Please try again.' };
  }
}

/** Wrap IPC handlers so Prisma Decimal/Date values are JSON-safe for Electron. */
function ipcHandle(
  ipcMain: IpcMain,
  channel: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (...args: any[]) => Promise<IApiResponse | Record<string, unknown>>,
  _prismaService?: PrismaService,
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    const senderId = event.sender.id;
    const guard = accessGuard;

    if (guard) {
      try {
        const denied = await guard.check(channel, senderId, args);
        if (denied) return { success: false, error: denied };
      } catch (err) {
        console.error(`[IPC] Access check failed for ${channel}:`, err);
        return { success: false, error: 'Could not verify your permissions. Please try again.' };
      }
    }

    // Propagate the acting user to PrismaService for audit logging. The signed-in
    // session is authoritative; the payload's userId is only a fallback.
    const sessionUserId = guard?.getSessionUserId(senderId);
    if (guardPrisma) {
      if (sessionUserId) {
        guardPrisma.setCurrentUserId(sessionUserId);
      } else if (args[0] && typeof args[0] === 'object' && args[0].userId) {
        guardPrisma.setCurrentUserId(args[0].userId);
      }
    }

    let result = await handler(...args);

    if (guard) {
      if (channel.startsWith('auth:')) guard.recordAuth(channel, senderId, args, result);
      if (PERMISSION_CHANGING_CHANNELS.has(channel)) guard.invalidate();
      guard.logActivity(channel, senderId, args, result);
      guard.logSettingChange(channel, senderId, args, result);
      result = await guard.filterResult(channel, senderId, result);
    }

    if (result && typeof result === 'object' && 'success' in result && result.success && 'data' in result && result.data !== undefined) {
      return { ...result, data: serializeForIpc(result.data) };
    }
    return result;
  });
}

/**
 * Handlers the first-run setup wizard needs before the NestJS context exists.
 * Registered ahead of window creation: the renderer calls db:get-config on mount,
 * which lands several seconds before the Nest bootstrap finishes.
 */
export function registerSetupIpcHandlers(ipcMain: IpcMain): void {
  // ─── Database Configuration & LAN Discovery ────────────
  ipcMain.handle('db:get-config', async () => {
    const data = loadDatabaseConfig();
    // Unreadable settings file (LAN-01): tell the renderer instead of hiding it.
    const loadError = getDatabaseConfigLoadError();
    return { success: true, data, ...(loadError ? { warning: loadError } : {}) };
  });

  ipcMain.handle('db:save-config', async (_event, config: IDatabaseConfig) => {
    const previous = loadDatabaseConfig();
    const next: IDatabaseConfig = { ...previous, ...config };
    if (next.role === 'CLIENT') {
      // Remember WHICH host was chosen (LAN-06), so startup auto-discovery keeps
      // following that installation instead of the first host that answers.
      const chosen = getLastDiscoveredHosts().find(
        (h) => h.ip === next.hostIp && (!next.hostPort || h.port === Number(next.hostPort)),
      );
      if (chosen?.installId) {
        next.hostInstallId = chosen.installId;
      } else if (previous.hostIp !== next.hostIp) {
        // A different host typed by hand: learn its id at the next start.
        delete next.hostInstallId;
      }
    }
    saveDatabaseConfig(next);
    return { success: true, message: 'Database configuration saved successfully' };
  });

  // The login screen shows the real build version before sign-in (UI-02).
  ipcMain.handle('system:version', async () => ({
    // Real build version, not a hardcoded string — see getAppVersion in license.service.
    app: app?.getVersion?.() || '0.0.0',
    node: process.versions.node,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  }));

  ipcMain.handle('db:discover-host', async () => {
    const hostsList = await discoverHostsOnLan(3000);
    return {
      success: hostsList.length > 0,
      data: hostsList,
    };
  });

  ipcMain.handle('db:test-host', async (_event, data?: { hostIp?: string; hostPort?: number } | string) => {
    let targetIp = '127.0.0.1';
    let port = 3306;
    if (typeof data === 'string') {
      targetIp = data;
    } else if (data && typeof data === 'object') {
      targetIp = data.hostIp || '127.0.0.1';
      port = Number(data.hostPort) || 3306;
    }
    targetIp = targetIp.trim();

    const start = Date.now();
    return new Promise((resolve) => {
      const socket = new net.Socket();
      socket.setTimeout(2500);
      socket.on('connect', () => {
        const pingMs = Math.max(1, Date.now() - start);
        socket.destroy();
        resolve({ success: true, message: `Successfully connected to Host (${targetIp}:${port})`, pingMs });
      });
      socket.on('timeout', () => {
        socket.destroy();
        resolve({ success: false, error: `Connection to Host (${targetIp}:${port}) timed out.` });
      });
      socket.on('error', (err) => {
        socket.destroy();
        resolve({ success: false, error: `Cannot reach Host (${targetIp}:${port}): ${err.message}` });
      });
      socket.connect(port, targetIp);
    });
  });

  // Restart so the new configuration is picked up by the whole startup chain
  // (DATABASE_URL resolution → embedded MySQL → NestJS bootstrap).
  ipcMain.handle('app:relaunch', async () => {
    app.relaunch();
    app.exit(0);
    return { success: true };
  });
}

export function registerIpcHandlers(ipcMain: IpcMain, nestApp: INestApplicationContext): void {
  const prismaService = nestApp.get(PrismaService);
  guardPrisma = prismaService;
  accessGuard = new IpcAccessGuard(prismaService);
  const authController = nestApp.get(AuthController);
  const companyController = nestApp.get(CompanyController);
  const fyController = nestApp.get(FinancialYearController);
  const accountGroupController = nestApp.get(AccountGroupController);
  const accountController = nestApp.get(AccountController);
  const brokerController = nestApp.get(BrokerController);
  const qualityController = nestApp.get(QualityController);
  const stockController = nestApp.get(StockController);
  const stockConversionController = nestApp.get(StockConversionController);
  const invoiceController = nestApp.get(InvoiceController);
  const challanController = nestApp.get(ChallanController);
  const jobController = nestApp.get(JobController);
  const journalController = nestApp.get(JournalController);
  const cashBankController = nestApp.get(CashBankController);
  const loanController = nestApp.get(LoanController);
  const reportController = nestApp.get(ReportController);
  const reportValidationController = nestApp.get(ReportValidationController);
  const printTemplateController = nestApp.get(PrintTemplateController);
  const backupController = nestApp.get(BackupController);
  const preferencesController = nestApp.get(PreferencesController);
  const auditController = nestApp.get(AuditController);
  const healthController = nestApp.get(HealthController);
  const licenseController = nestApp.get(LicenseController);
  const superAdminController = nestApp.get(SuperAdminController);
  const dashboardController = nestApp.get(DashboardController);
  const notificationController = nestApp.get(NotificationController);
  const userWorkspaceController = nestApp.get(UserWorkspaceController);
  const exchangeRateController = nestApp.get(ExchangeRateController);

  // Helper: wrap with prisma userId propagation for write-heavy channels
  const p = prismaService;

  // ─── Dashboard ───────────────────────────────────────────
  ipcHandle(ipcMain, 'dashboard:get-telemetry', (payload) => dashboardController.handleGetTelemetry(payload), p);
  ipcHandle(ipcMain, 'dashboard:get-analytics', (payload) => dashboardController.handleGetAnalytics(payload), p);

  // ─── Notifications ───────────────────────────────────────
  ipcHandle(ipcMain, 'notification:get-all', (payload) => notificationController.handleGetNotifications(payload));
  ipcHandle(ipcMain, 'notification:mark-read', (payload) => notificationController.handleMarkAsRead(payload));
  ipcHandle(ipcMain, 'notification:mark-all-read', (payload) => notificationController.handleMarkAllAsRead(payload));
  ipcHandle(ipcMain, 'notification:dismiss', (payload) => notificationController.handleDismiss(payload));

  // ─── User Personal Workspace ─────────────────────────────
  ipcHandle(ipcMain, 'workspace:get', (payload) => userWorkspaceController.handleGetWorkspace(payload));
  ipcHandle(ipcMain, 'workspace:update', (payload) => userWorkspaceController.handleUpdateWorkspace(payload));
  ipcHandle(ipcMain, 'workspace:log-recent', (payload) => userWorkspaceController.handleLogRecentPage(payload));

  // ─── System ──────────────────────────────────────────────
  ipcMain.handle('system:ping', async () => ({
    success: true,
    message: 'DIAMO ERP is running',
    timestamp: new Date().toISOString(),
  }));

  // system:version is registered in registerSetupIpcHandlers (needed before login).

  // SEC-01: the LAN login CLIENT PCs must enter. Shown on the HOST's Database
  // setup page; super admin only, and only on a HOST.
  ipcMain.handle('db:get-lan-credentials', async (event) => {
    const cfg = loadDatabaseConfig();
    if (cfg.role !== 'HOST') return { success: false, error: 'Only the Host PC has a LAN login.' };
    const userId = accessGuard?.getSessionUserId(event.sender.id) ?? null;
    const user = userId
      ? await prismaService.user.findUnique({ where: { id: userId }, select: { isSuperAdmin: true } })
      : null;
    if (!user?.isSuperAdmin) return { success: false, error: 'Only the super admin can view the LAN login.' };
    return { success: true, data: getLanCredentials() };
  });

  // Developer tools: reset a Super Admin password (Host PC + developer key).
  registerDeveloperResetIpc(ipcMain, prismaService);

  // ─── LAN update distribution (HOST publishes, CLIENTs pull) ──
  ipcMain.handle('update:lan-status', async () => {
    const config = loadDatabaseConfig();
    return { success: true, data: { ...getLanUpdateStatus(), role: config.role, hostIp: config.hostIp } };
  });

  ipcMain.handle('update:publish-lan', async () => {
    try {
      const config = loadDatabaseConfig();
      if (config.role !== 'HOST') {
        return { success: false, error: 'Only the HOST PC can publish updates to the network.' };
      }
      // Normally the installer for this build is still on disk (Downloads,
      // Desktop, or beside the app), so nothing needs to be selected.
      const discovered = findLocalInstaller(app.getVersion());
      if (discovered) {
        return { success: true, data: await publishUpdateToLan(discovered) };
      }

      // Nothing found — ask where the installer is, rather than failing.
      const window = BrowserWindow.getFocusedWindow();
      if (!window) return { success: false, error: 'No active window found' };

      const result = await dialog.showOpenDialog(window, {
        title: 'Locate the DIAMO ERP installer (DIAMO ERP Setup <version>.exe)',
        properties: ['openFile'],
        filters: [{ name: 'DIAMO ERP Installer', extensions: ['exe'] }],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, error: 'Selection cancelled' };
      }

      const status = await publishUpdateToLan(result.filePaths[0]);
      return { success: true, data: status };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to publish the update' };
    }
  });

  ipcMain.handle('system:check-update', async () => {
    try {
      const { autoUpdater } = require('electron-updater');
      const result = await autoUpdater.checkForUpdates();
      return { success: true, version: result?.updateInfo?.version };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to check for updates' };
    }
  });

  ipcMain.handle('system:get-db-config', async () => {
    const fs = require('fs');
    const path = require('path');
    const configPath = app ? path.join(app.getPath('userData'), '.env') : path.join(process.cwd(), '.env');
    let currentUrl = process.env.DATABASE_URL || '';
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, 'utf8');
      const match = content.match(/DATABASE_URL=["']?([^"'\n]+)["']?/);
      if (match) currentUrl = match[1];
    }
    return { success: true, databaseUrl: currentUrl };
  });

  ipcMain.handle('system:save-db-config', async (_, payload: { databaseUrl: string }) => {
    try {
      const fs = require('fs');
      const path = require('path');
      const configPath = app ? path.join(app.getPath('userData'), '.env') : path.join(process.cwd(), '.env');
      const envContent = `DATABASE_URL="${payload.databaseUrl}"\nNODE_ENV="production"\n`;
      fs.writeFileSync(configPath, envContent, 'utf8');
      process.env.DATABASE_URL = payload.databaseUrl;
      return { success: true, message: 'Database configuration saved successfully. Please restart application.' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to save database configuration' };
    }
  });

  ipcMain.handle('system:quit-and-install', async () => {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.quitAndInstall();
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('system:print-to-pdf', async (event, payload: {
    filename: string;
    pageSize?: string;
    landscape?: boolean;
    margins?: { top?: number; bottom?: number; left?: number; right?: number };
    preferCSSPageSize?: boolean;
  }) => {
    const refused = await guardDirectCall('system:print-to-pdf', event, payload);
    if (refused) return refused;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { success: false, error: 'No active window found' };

    const { filePath } = await dialog.showSaveDialog(win, {
      title: 'Export Document as PDF',
      defaultPath: payload.filename,
      filters: [{ name: 'PDF Files', extensions: ['pdf'] }]
    });

    if (!filePath) {
      return { success: false, error: 'Cancelled' };
    }

    try {
      const data = await event.sender.printToPDF({
        margins: payload.margins || {
          top: 0.4,
          bottom: 0.4,
          left: 0.4,
          right: 0.4
        },
        pageSize: (payload.pageSize as any) || 'A4',
        printBackground: true,
        landscape: payload.landscape ?? false,
        preferCSSPageSize: payload.preferCSSPageSize ?? true,
      });

      const fs = require('fs');
      fs.writeFileSync(filePath, data);
      return { success: true, filePath };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to generate PDF' };
    }
  });

  ipcMain.handle('system:print-document', async (event, payload?: { pageSize?: string; landscape?: boolean; silent?: boolean }) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { success: false, error: 'No active window found' };

    return new Promise((resolve) => {
      win.webContents.print(
        {
          silent: payload?.silent ?? false,
          printBackground: true,
          pageSize: (payload?.pageSize as any) || 'A4',
          landscape: payload?.landscape ?? false,
          margins: { marginType: 'none' },
        },
        (success, failureReason) => {
          if (!success && failureReason !== 'cancelled') {
            resolve({ success: false, error: failureReason });
          } else {
            resolve({ success, cancelled: failureReason === 'cancelled' });
          }
        }
      );
    });
  });

  // Stock export (DIAMO / RapNet / VDB / Nivoda): proper Save dialog with the real
  // file name, and the renderer learns whether the user actually saved (EXP-01).
  ipcMain.handle('stock:save-export-file', async (event, payload: { fileName: string; content: string; encoding?: 'utf8' | 'base64'; fileType?: 'CSV' | 'XLSX' }) => {
    const refused = await guardDirectCall('stock:save-export-file', event, payload);
    if (refused) return refused;
    try {
      const win = BrowserWindow.fromWebContents(event.sender);
      const isXlsx = payload.fileType === 'XLSX';
      const options = {
        title: 'Save Stock Export',
        defaultPath: payload.fileName,
        filters: isXlsx
          ? [{ name: 'Excel Workbook', extensions: ['xlsx'] }]
          : [{ name: 'CSV Files', extensions: ['csv'] }],
      };
      const { filePath, canceled } = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      if (canceled || !filePath) return { success: false, error: 'Cancelled' };
      const fs = require('fs');
      fs.writeFileSync(filePath, Buffer.from(payload.content, payload.encoding === 'base64' ? 'base64' : 'utf8'));
      return { success: true, data: { filePath } };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to save export file' };
    }
  });

  ipcMain.handle('system:save-file-direct', async (event, payload: { targetPath: string; filename: string; content: string; encoding?: string }) => {
    const refused = await guardDirectCall('system:save-file-direct', event, payload);
    if (refused) return refused;
    try {
      const fs = require('fs');
      const path = require('path');

      // SEC-02: only a plain report file name, and only into an approved folder
      // (the app's own export folders, a folder picked in a dialog, or one the
      // user approves now in a native prompt) — never an arbitrary path.
      const nameError = validateExportFileName(payload.filename);
      if (nameError) return { success: false, error: nameError };
      const fullDir = resolveExportDir(payload.targetPath);
      const folderError = await ensureFolderAllowed(fullDir, BrowserWindow.fromWebContents(event.sender));
      if (folderError) return { success: false, error: folderError };

      if (!fs.existsSync(fullDir)) {
        fs.mkdirSync(fullDir, { recursive: true });
      }

      const filePath = path.join(fullDir, payload.filename);
      if (payload.encoding === 'base64') {
        fs.writeFileSync(filePath, Buffer.from(payload.content, 'base64'));
      } else {
        fs.writeFileSync(filePath, payload.content, 'utf-8');
      }
      return { success: true, filePath };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to save file' };
    }
  });

  ipcMain.handle('system:open-file', async (_, payload: { filePath: string }) => {
    try {
      const { shell } = require('electron');
      const fs = require('fs');
      // Only report files the app saved into an approved folder — never programs.
      if (!canOpenExportedFile(payload.filePath)) {
        return { success: false, error: 'This file cannot be opened from DIAMO ERP.' };
      }
      if (!fs.existsSync(payload.filePath)) {
        return { success: false, error: 'File does not exist on disk' };
      }
      await shell.openPath(payload.filePath);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to open file' };
    }
  });

  ipcMain.handle('system:filter-existing-files', async (_, payload: { archives: any[] }) => {
    try {
      const fs = require('fs');
      const filtered = payload.archives.filter(a => {
        let path = a.filePath;
        if (!path && a.params && a.params.includes('Saved Path: ')) {
          path = a.params.split('Saved Path: ')[1]?.trim();
        }
        if (!path) return true; // Keep initial metadata-only mocks
        return fs.existsSync(path);
      });
      return { success: true, archives: filtered };
    } catch (err: any) {
      return { success: false, error: err.message, archives: payload.archives };
    }
  });

  ipcMain.handle('system:print-pdf-direct', async (event, payload: { html: string; targetPath: string; filename: string }) => {
    const refused = await guardDirectCall('system:print-pdf-direct', event, payload);
    if (refused) return refused;
    const { BrowserWindow } = require('electron');
    const fs = require('fs');
    const path = require('path');
    const os = require('os');

    // SEC-02: same folder / file-name rules as system:save-file-direct.
    const nameError = validateExportFileName(payload.filename);
    if (nameError) return { success: false, error: nameError };
    const fullDir = resolveExportDir(payload.targetPath);
    const folderError = await ensureFolderAllowed(fullDir, BrowserWindow.fromWebContents(event.sender));
    if (folderError) return { success: false, error: folderError };

    const workerWin = new BrowserWindow({
      show: false,
      width: 1200,
      height: 800,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true
      }
    });

    const tempFilePath = path.join(os.tmpdir(), `diamo_temp_print_${Date.now()}.html`);

    try {
      // Extract active CSS styles and variables from main window, converting relative paths to absolute paths
      let styles = '';
      try {
        styles = await event.sender.executeJavaScript(`
          (() => {
            const origin = window.location.origin;
            return Array.from(document.querySelectorAll('style, link[rel="stylesheet"]'))
              .map(el => {
                if (el.tagName === 'LINK' && el.getAttribute('href')?.startsWith('/')) {
                  const clone = el.cloneNode(true);
                  clone.setAttribute('href', origin + el.getAttribute('href'));
                  return clone.outerHTML;
                }
                return el.outerHTML;
              })
              .join('\\n');
          })()
        `);
      } catch (e) {
        console.error('Failed to extract styles from main window', e);
      }

      const resetStyles = `
        <style>
          html, body {
            display: block !important;
            flex-direction: column !important;
            width: 100% !important;
            height: auto !important;
            background: #ffffff !important;
            padding: 0 !important;
            margin: 0 !important;
          }
          #print-area, .print-page {
            display: block !important;
            width: 100% !important;
            max-width: 100% !important;
            margin: 0 !important;
            padding: 20mm !important;
            box-sizing: border-box !important;
          }
        </style>
      `;

      // Prepend extracted styles to the head tag
      const styledHtml = payload.html.includes('</head>')
        ? payload.html.replace('</head>', `${styles}${resetStyles}</head>`)
        : `<head>${styles}${resetStyles}</head>${payload.html}`;

      fs.writeFileSync(tempFilePath, styledHtml, 'utf-8');
      await workerWin.loadFile(tempFilePath);

      // Wait a moment for rendering and fonts to paint
      await new Promise((resolve) => setTimeout(resolve, 250));

      const data = await workerWin.webContents.printToPDF({
        margins: {
          top: 0.4,
          bottom: 0.4,
          left: 0.4,
          right: 0.4
        },
        pageSize: 'A4',
        printBackground: true,
        landscape: false,
      });

      if (!fs.existsSync(fullDir)) {
        fs.mkdirSync(fullDir, { recursive: true });
      }

      const filePath = path.join(fullDir, payload.filename);
      fs.writeFileSync(filePath, data);

      workerWin.close();
      try {
        fs.unlinkSync(tempFilePath);
      } catch (e) {}

      return { success: true, filePath };
    } catch (err: any) {
      workerWin.close();
      try {
        fs.unlinkSync(tempFilePath);
      } catch (e) {}
      return { success: false, error: err.message || 'Failed to print background PDF' };
    }
  });

  // ─── Stage 1: Auth ───────────────────────────────────────
  ipcHandle(ipcMain, 'auth:login', (payload) => authController.handleLogin(payload));
  ipcHandle(ipcMain, 'auth:logout', (payload) => authController.handleLogout(payload));
  ipcHandle(ipcMain, 'auth:session', (payload) => authController.handleSession(payload));

  // ─── Stage 1: Company ────────────────────────────────────
  ipcHandle(ipcMain, 'company:list', () => companyController.handleList());
  ipcHandle(ipcMain, 'company:states', () => companyController.handleListStates());
  ipcHandle(ipcMain, 'company:get', (id: number) => companyController.handleGet(id));
  ipcHandle(ipcMain, 'company:create', (payload) => companyController.handleCreate(payload));
  ipcHandle(ipcMain, 'company:update', (payload) => companyController.handleUpdate(payload));
  ipcHandle(ipcMain, 'company:delete', async (id: number) => {
    // CMP-03: take a full database backup first; if it cannot be made, do not delete.
    try {
      const company = await prismaService.company.findUnique({ where: { id }, select: { companyName: true } });
      await nestApp
        .get(BackupService)
        .createBackup(id, 'AUTO', `Safety backup before deleting company ${company?.companyName ?? '#' + id}`);
    } catch (err) {
      return {
        success: false,
        error: `The company was NOT deleted because the safety backup could not be created: ${(err as Error).message}`,
      };
    }
    return companyController.handleDelete(id);
  });

  // ─── Stage 1: Financial Year ─────────────────────────────
  ipcHandle(ipcMain, 'fy:list', (companyId: number) => fyController.handleList(companyId));
  ipcHandle(ipcMain, 'fy:create', (payload) => fyController.handleCreate(payload));
  ipcHandle(ipcMain, 'fy:update', (payload) => fyController.handleUpdate(payload));
  ipcHandle(ipcMain, 'fy:activate', (payload) => fyController.handleActivate(payload));
  ipcHandle(ipcMain, 'fy:toggle-closed', (payload) => fyController.handleToggleClosed(payload));
  ipcHandle(ipcMain, 'fy:delete', (payload) => fyController.handleDelete(payload));

  // ─── Stage 2: Account Group ────────────────────────────
  ipcHandle(ipcMain, 'account-group:list', (companyId: number) => accountGroupController.handleList(companyId));
  ipcHandle(ipcMain, 'account-group:tree', (companyId: number) => accountGroupController.handleTree(companyId));
  ipcHandle(ipcMain, 'account-group:get', (payload) => accountGroupController.handleGet(payload));
  ipcHandle(ipcMain, 'account-group:create', (payload) => accountGroupController.handleCreate(payload));
  ipcHandle(ipcMain, 'account-group:update', (payload) => accountGroupController.handleUpdate(payload));
  ipcHandle(ipcMain, 'account-group:delete', (payload) => accountGroupController.handleDelete(payload));
  ipcHandle(ipcMain, 'account-group:seed', (companyId: number) => accountGroupController.handleSeed({ companyId }));

  // ─── Stage 2: Account ────────────────────────────────────
  ipcHandle(ipcMain, 'account:list', (payload) => accountController.handleList(payload));
  ipcHandle(ipcMain, 'account:search', (payload) => accountController.handleSearch(payload));
  ipcHandle(ipcMain, 'account:get', (payload) => accountController.handleGet(payload));
  ipcHandle(ipcMain, 'account:create', (payload) => accountController.handleCreate(payload));
  ipcHandle(ipcMain, 'account:update', (payload) => accountController.handleUpdate(payload));
  ipcHandle(ipcMain, 'account:update-status', (payload) => accountController.handleUpdateStatus(payload));
  ipcHandle(ipcMain, 'account:delete', (payload) => accountController.handleDelete(payload));
  ipcHandle(ipcMain, 'account:seed-defaults', (payload) => accountController.handleSeedDefaults(payload));

  // ─── Stage 2: Broker ─────────────────────────────────────
  ipcHandle(ipcMain, 'broker:list', (companyId: number) => brokerController.handleList(companyId));
  ipcHandle(ipcMain, 'broker:get', (payload) => brokerController.handleGet(payload));
  ipcHandle(ipcMain, 'broker:create', (payload) => brokerController.handleCreate(payload));
  ipcHandle(ipcMain, 'broker:update', (payload) => brokerController.handleUpdate(payload));
  ipcHandle(ipcMain, 'broker:delete', (payload) => brokerController.handleDelete(payload));

  // ─── Stage 2: Quality ────────────────────────────────────
  ipcHandle(ipcMain, 'quality:list', (payload) => qualityController.handleList(payload));
  ipcHandle(ipcMain, 'quality:get', (payload) => qualityController.handleGet(payload));
  ipcHandle(ipcMain, 'quality:create', (payload) => qualityController.handleCreate(payload));
  ipcHandle(ipcMain, 'quality:update', (payload) => qualityController.handleUpdate(payload));
  ipcHandle(ipcMain, 'quality:delete', (payload) => qualityController.handleDelete(payload));
  ipcHandle(ipcMain, 'quality:hsn-list', () => qualityController.handleHsnList());

  // ─── Stage 3: Stock / Inventory ──────────────────────────
  ipcHandle(ipcMain, 'stock:list', (payload) => stockController.handleList(payload));
  ipcHandle(ipcMain, 'stock:get', (payload) => stockController.handleGet(payload));
  ipcHandle(ipcMain, 'stock:create', (payload) => stockController.handleCreate(payload));
  ipcHandle(ipcMain, 'stock:update', (payload) => stockController.handleUpdate(payload));
  ipcHandle(ipcMain, 'stock:delete', (payload) => stockController.handleDelete(payload));
  ipcHandle(ipcMain, 'stock:search', (payload) => stockController.handleSearch(payload));
  ipcHandle(ipcMain, 'stock:timeline', (payload) => stockController.handleTimeline(payload));
  ipcHandle(ipcMain, 'stock:preview-id', (payload) => stockController.handlePreviewId(payload));
  ipcHandle(ipcMain, 'stock:get-config', (companyId: number) => stockController.handleGetConfig(companyId));
  ipcHandle(ipcMain, 'stock:save-config', (payload) => stockController.handleSaveConfig(payload));
  ipcHandle(ipcMain, 'stock:get-all-configs', (payload) => stockController.handleGetAllVoucherConfigs(payload));
  ipcHandle(ipcMain, 'stock:save-voucher-config', (payload) => stockController.handleSaveVoucherConfig(payload));
  ipcHandle(ipcMain, 'stock:shapes-list', (companyId: number) => stockController.handleListShapes(companyId));
  ipcHandle(ipcMain, 'stock:import-csv', (payload) => stockController.handleImportCsv(payload));

  // ─── Stock Conversion (Quality Transformation) ────────────
  ipcHandle(ipcMain, 'stock-conversion:list', (payload) => stockConversionController.handleList(payload));
  ipcHandle(ipcMain, 'stock-conversion:get', (payload) => stockConversionController.handleGet(payload));
  ipcHandle(ipcMain, 'stock-conversion:by-packet', (payload) => stockConversionController.handleGetByPacket(payload));
  ipcHandle(ipcMain, 'stock-conversion:create', (payload) => stockConversionController.handleCreate(payload));
  ipcHandle(ipcMain, 'stock-conversion:update', (payload) => stockConversionController.handleUpdate(payload));
  ipcHandle(ipcMain, 'stock-conversion:delete', (payload) => stockConversionController.handleDelete(payload));

  // ─── Stage 4: Invoices ───────────────────────────────────
  ipcHandle(ipcMain, 'invoice:list', (payload) => invoiceController.handleList(payload));
  ipcHandle(ipcMain, 'invoice:preview-number', (payload) => invoiceController.handlePreviewNumber(payload));
  ipcHandle(ipcMain, 'invoice:get', (payload) => invoiceController.handleGet(payload));
  ipcHandle(ipcMain, 'invoice:create', (payload) => invoiceController.handleCreate(payload));
  ipcHandle(ipcMain, 'invoice:update', (payload) => invoiceController.handleUpdate(payload));
  ipcHandle(ipcMain, 'invoice:delete', (payload) => invoiceController.handleDelete(payload));
  ipcHandle(ipcMain, 'invoice:memo-holds', (payload) => invoiceController.handleMemoHolds(payload));

  // ─── Stage 6: Challans ───────────────────────────────────
  ipcHandle(ipcMain, 'challan:list', (payload) => challanController.handleList(payload));
  ipcHandle(ipcMain, 'challan:get', (payload) => challanController.handleGet(payload));
  ipcHandle(ipcMain, 'challan:preview-number', (payload) => challanController.handlePreviewNumber(payload));
  ipcHandle(ipcMain, 'challan:create', (payload) => challanController.handleCreate(payload));
  ipcHandle(ipcMain, 'challan:update', (payload) => challanController.handleUpdate(payload));
  ipcHandle(ipcMain, 'challan:delete', (payload) => challanController.handleDelete(payload));
  ipcHandle(ipcMain, 'challan:update-status', (payload) => challanController.handleUpdateStatus(payload));

  // ─── Stage 8: Job Book ────────────────────────────────────
  ipcHandle(ipcMain, 'job:list', (payload) => jobController.handleList(payload));
  ipcHandle(ipcMain, 'job:get', (payload) => jobController.handleGet(payload));
  ipcHandle(ipcMain, 'job:preview-number', (payload) => jobController.handlePreviewNumber(payload));
  ipcHandle(ipcMain, 'job:create', (payload) => jobController.handleCreate(payload));
  ipcHandle(ipcMain, 'job:create-unified', (payload) => jobController.handleCreateUnified(payload));
  ipcHandle(ipcMain, 'job:update-unified', (payload) => jobController.handleUpdateUnified(payload));
  ipcHandle(ipcMain, 'job:receive-bill', (payload) => jobController.handleReceiveAndBill(payload));
  ipcHandle(ipcMain, 'job:cancel', (payload) => jobController.handleCancel(payload));
  ipcHandle(ipcMain, 'job:generate-pdf', (payload) => jobController.handleGeneratePdf(payload));
  ipcHandle(ipcMain, 'job:delete', (payload) => jobController.handleDelete(payload));

  // ─── Phase 8: Accounting (JV) ─────────────────────────────
  ipcHandle(ipcMain, 'journal:list', (payload) => journalController.handleList(payload));
  ipcHandle(ipcMain, 'journal:preview-number', (payload) => journalController.handlePreviewNumber(payload));
  ipcHandle(ipcMain, 'journal:pending-bills', (payload) => journalController.handleGetPendingBills(payload));
  ipcHandle(ipcMain, 'journal:create', (payload) => journalController.handleCreate(payload));
  ipcHandle(ipcMain, 'journal:delete', (payload) => journalController.handleDelete(payload));

  // ─── Phase 9: Cash & Bank Vouchers ────────────────────────
  ipcHandle(ipcMain, 'cashbank:list', (payload) => cashBankController.handleList(payload));
  ipcHandle(ipcMain, 'cashbank:balance', (payload) => cashBankController.handleGetRunningBalance(payload));
  ipcHandle(ipcMain, 'cashbank:unpaid-purchases', (payload) => cashBankController.handleListUnpaidPurchases(payload));
  ipcHandle(ipcMain, 'cashbank:unpaid-sales', (payload) => cashBankController.handleListUnpaidSales(payload));
  ipcHandle(ipcMain, 'cashbank:party-notes', (payload) => cashBankController.handleListPartyNotes(payload));
  ipcHandle(ipcMain, 'cashbank:preview-number', (payload) => cashBankController.handlePreviewNumber(payload));
  ipcHandle(ipcMain, 'cashbank:create', (payload) => cashBankController.handleCreate(payload));
  ipcHandle(ipcMain, 'cashbank:delete', (payload) => cashBankController.handleDelete(payload));

  // ─── Loan Management ──────────────────────────────────────
  ipcHandle(ipcMain, 'loan:list', (payload) => loanController.handleList(payload));
  ipcHandle(ipcMain, 'loan:preview-number', (payload) => loanController.handlePreviewNumber(payload));
  ipcHandle(ipcMain, 'loan:create', (payload) => loanController.handleCreate(payload));
  ipcHandle(ipcMain, 'loan:repay', (payload) => loanController.handleRepay(payload));
  ipcHandle(ipcMain, 'loan:write-off', (payload) => loanController.handleWriteOff(payload));
  ipcHandle(ipcMain, 'loan:delete', (payload) => loanController.handleDelete(payload));
  ipcHandle(ipcMain, 'loan:onhand', (payload) => loanController.handleGetOnHandMoney(payload));
  ipcHandle(ipcMain, 'loan:pdf', (payload) => loanController.handleGeneratePdf(payload));

  // ─── Phase 11: Enterprise Reports ────────────────────────
  ipcHandle(ipcMain, 'report:ledger', (payload) => reportController.handleGetLedger(payload));
  ipcHandle(ipcMain, 'report:trial-balance', (payload) => reportController.handleGetTrialBalance(payload));
  ipcHandle(ipcMain, 'report:profit-loss', (payload) => reportController.handleGetProfitLoss(payload));
  ipcHandle(ipcMain, 'report:balance-sheet', (payload) => reportController.handleGetBalanceSheet(payload));
  ipcHandle(ipcMain, 'report:outstanding', (payload) => reportController.handleGetOutstanding(payload));
  ipcHandle(ipcMain, 'report:stock', (payload) => reportController.handleGetStockReport(payload));
  ipcHandle(ipcMain, 'report:gst-dashboard', (payload) => reportController.handleGetGstDashboard(payload));
  ipcHandle(ipcMain, 'report:gstr1', (payload) => reportController.handleGetGstr1Report(payload));
  ipcHandle(ipcMain, 'report:gstr1-json', (payload) => reportController.handleGenerateGstr1Json(payload));
  ipcHandle(ipcMain, 'report:gst-registers', (payload) => reportController.handleGetGstRegisters(payload));
  ipcHandle(ipcMain, 'report:reconcile-itc', (payload) => reportController.handleReconcileItc(payload));
  ipcHandle(ipcMain, 'report:gstr3b-summary', (payload) => reportController.handleGetGstr3bSummary(payload));
  ipcHandle(ipcMain, 'report:gst-analytics', (payload) => reportController.handleGetGstAnalytics(payload));
  ipcHandle(ipcMain, 'report:gstr2b-get', (payload) => reportController.handleGetGstr2bUpload(payload));
  ipcHandle(ipcMain, 'report:gstr2b-save', (payload) => reportController.handleSaveGstr2bUpload(payload));
  ipcHandle(ipcMain, 'report:gstr2b-delete', (payload) => reportController.handleDeleteGstr2bUpload(payload));
  ipcHandle(ipcMain, 'report:day-book', (payload) => reportController.handleGetDayBookSummary(payload));
  ipcHandle(ipcMain, 'report:day-book-list', (payload) => reportController.handleGetDayBookDatesList(payload));

  // ─── Phase 11.6: TDS & TCS Reports ────────────────────────
  ipcHandle(ipcMain, 'report:tds-register', (payload) => reportController.handleGetTdsRegister(payload));
  ipcHandle(ipcMain, 'report:tcs-register', (payload) => reportController.handleGetTcsRegister(payload));
  ipcHandle(ipcMain, 'report:tds-tcs-dashboard', (payload) => reportController.handleGetTdsTcsDashboard(payload));
  ipcHandle(ipcMain, 'report:tds-partywise', (payload) => reportController.handleGetTdsPartywise(payload));
  ipcHandle(ipcMain, 'report:tcs-partywise', (payload) => reportController.handleGetTcsPartywise(payload));

  // ─── Phase 11.8: Enterprise MIS & Business Analytics ─────
  ipcHandle(ipcMain, 'report:mis-dashboard', (payload) => reportController.handleGetMisDashboard(payload));
  ipcHandle(ipcMain, 'report:mis-stock-job', (payload) => reportController.handleGetMisStockJobAnalytics(payload));
  ipcHandle(ipcMain, 'report:mis-ratios', (payload) => reportController.handleGetMisFinancialRatios(payload));

  // ─── Phase 11.2: Financial Statement Additions ─────────────
  ipcHandle(ipcMain, 'report:cash-flow', (payload) => reportController.handleGetCashFlow(payload));
  ipcHandle(ipcMain, 'report:fund-flow', (payload) => reportController.handleGetFundFlow(payload));

  // ─── Phase 11.10: Enterprise Report Validation & Auditing ───
  ipcHandle(ipcMain, 'report:run-health-checks', (payload) => reportValidationController.handleRunHealthChecks(payload));
  ipcHandle(ipcMain, 'report:get-validation-history', (payload) => reportValidationController.handleGetValidationHistory(payload));
  ipcHandle(ipcMain, 'report:generate-certificate', (payload) => reportValidationController.handleGenerateCertificate(payload));

  // ─── Phase 13.5: Print Template Configuration ──────────────
  ipcHandle(ipcMain, 'print:get-template-config', (payload) => printTemplateController.handleGetTemplateConfig(payload));
  ipcHandle(ipcMain, 'print:save-template-config', (payload) => printTemplateController.handleSaveTemplateConfig(payload));
  ipcHandle(ipcMain, 'print:get-all-templates', (payload) => printTemplateController.handleGetAllTemplates(payload));
  ipcHandle(ipcMain, 'print:reset-template-config', (payload) => printTemplateController.handleResetTemplateConfig(payload));
  ipcHandle(ipcMain, 'print:copy-template-config', (payload) => printTemplateController.handleCopyTemplateConfig(payload));

  // ─── Phase 13.6: Backup & Recovery Management ───────────────
  ipcHandle(ipcMain, 'backup:get-settings', (payload) => backupController.handleGetSettings(payload));
  ipcHandle(ipcMain, 'backup:save-settings', (payload) => backupController.handleSaveSettings(payload));
  ipcHandle(ipcMain, 'backup:create', (payload) => backupController.handleCreateBackup(payload));
  ipcHandle(ipcMain, 'backup:get-history', (payload) => backupController.handleGetHistory(payload));
  ipcHandle(ipcMain, 'backup:restore', (payload) => backupController.handleRestoreBackup(payload));
  ipcHandle(ipcMain, 'backup:delete', (payload) => backupController.handleDeleteBackup(payload));
  ipcHandle(ipcMain, 'backup:delete-all', (payload) => backupController.handleDeleteAllBackups(payload));
  ipcHandle(ipcMain, 'backup:restore-file', (payload) => backupController.handleRestoreFromFile(payload));

  // Custom dialog folder picker channel (parented to the calling window, so it
  // also works when the app window is not focused)
  ipcMain.handle('backup:select-folder', async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, error: 'Selection cancelled' };
    }
    // A folder the user picked in a dialog may receive exported files (SEC-02).
    approveExportFolder(result.filePaths[0]);
    return { success: true, data: { path: result.filePaths[0] } };
  });

  // Backup file picker for "Restore from file…"
  ipcMain.handle('backup:select-file', async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
    const options: Electron.OpenDialogOptions = {
      properties: ['openFile'],
      filters: [{ name: 'DIAMO backup', extensions: ['json', 'sql'] }],
    };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, error: 'Selection cancelled' };
    }
    return { success: true, data: { path: result.filePaths[0] } };
  });

  // ─── Phase 13.7: System Preferences ─────────────────────────
  ipcHandle(ipcMain, 'preferences:get-settings', (payload) => preferencesController.handleGetSettings(payload));
  ipcHandle(ipcMain, 'preferences:save-settings', (payload) => preferencesController.handleSaveSettings(payload));

  // ─── Exchange Rate (Multi-Currency Support) ─────────────────
  ipcHandle(ipcMain, 'exchange-rate:log', (payload) => exchangeRateController.handleLogRate(payload));
  ipcHandle(ipcMain, 'exchange-rate:latest', (payload) => exchangeRateController.handleGetLatestRate(payload));
  ipcHandle(ipcMain, 'exchange-rate:for-date', (payload) => exchangeRateController.handleGetRateForDate(payload));
  ipcHandle(ipcMain, 'exchange-rate:history', (payload) => exchangeRateController.handleGetRateHistory(payload));
  ipcHandle(ipcMain, 'exchange-rate:update', (payload) => exchangeRateController.handleUpdateRate(payload));
  ipcHandle(ipcMain, 'exchange-rate:delete', (payload) => exchangeRateController.handleDeleteRate(payload));

  // ─── Phase 13.8: Audit & Security Controls ─────────────────
  ipcHandle(ipcMain, 'audit:get-settings', (payload) => auditController.handleGetSettings(payload));
  ipcHandle(ipcMain, 'audit:save-settings', (payload) => auditController.handleSaveSettings(payload));
  ipcHandle(ipcMain, 'audit:list', (payload) => auditController.handleListLogs(payload));

  // ─── Phase 13.9 & 16: Database Health & System Diagnostics ───────
  ipcHandle(ipcMain, 'health:get-status', (payload) => healthController.handleGetStatus(payload));
  ipcHandle(ipcMain, 'health:run-diagnostics', (payload) => healthController.handleRunDiagnostics(payload));
  ipcHandle(ipcMain, 'health:optimize-db', (payload) => healthController.handleOptimizeDb(payload));
  ipcHandle(ipcMain, 'health:clear-cache', (payload) => healthController.handleClearCache(payload));
  ipcHandle(ipcMain, 'health:run-integrity-audit', (payload) => healthController.handleRunIntegrityAudit(payload));
  ipcHandle(ipcMain, 'health:apply-repair', (payload) => healthController.handleApplyDataRepair(payload));

  // ─── Phase 13.10: License & Version Management ──────────────
  ipcHandle(ipcMain, 'license:get-info', (payload) => licenseController.handleGetInfo(payload));
  ipcHandle(ipcMain, 'license:reset-uptime', (payload) => licenseController.handleResetUptime(payload));
  ipcHandle(ipcMain, 'license:check-update', (payload) => licenseController.handleCheckForUpdates(payload));
  ipcHandle(ipcMain, 'license:apply-update', (payload) => licenseController.handleApplyUpdate(payload));

  // ─── Phase 14.1: Super Admin Management ─────────────────────
  ipcHandle(ipcMain, 'admin:get-profile', (payload) => superAdminController.handleGetProfile(payload));
  ipcHandle(ipcMain, 'admin:update-profile', (payload) => superAdminController.handleUpdateProfile(payload));
  ipcHandle(ipcMain, 'admin:change-password', (payload) => superAdminController.handleChangePassword(payload));
  ipcHandle(ipcMain, 'admin:set-backup-password', (payload) => superAdminController.handleSetBackupDeletionPassword(payload));
  ipcHandle(ipcMain, 'admin:get-metrics', (payload) => superAdminController.handleGetMetrics(payload));
  ipcHandle(ipcMain, 'admin:terminate-session', (payload) => superAdminController.handleTerminateSession(payload));

  // ─── Phase 14.2: User & Employee Management ─────────────────
  ipcHandle(ipcMain, 'admin:list-users', (payload) => superAdminController.handleListUsers(payload));
  ipcHandle(ipcMain, 'admin:create-user', (payload) => superAdminController.handleCreateUser(payload));
  ipcHandle(ipcMain, 'admin:update-user', (payload) => superAdminController.handleUpdateUser(payload));
  ipcHandle(ipcMain, 'admin:change-user-password', (payload) => superAdminController.handleChangeUserPassword(payload));
  ipcHandle(ipcMain, 'admin:toggle-user-lock', (payload) => superAdminController.handleToggleUserLock(payload));
  ipcHandle(ipcMain, 'admin:toggle-user-status', (payload) => superAdminController.handleToggleUserStatus(payload));
  ipcHandle(ipcMain, 'admin:delete-user', (payload) => superAdminController.handleDeleteUser(payload));

  // ─── Phase 14.4: Page Access Control ────────────────────────
  ipcHandle(ipcMain, 'admin:get-user-permissions', (payload) => superAdminController.handleGetUserPermissions(payload));
  ipcHandle(ipcMain, 'admin:save-user-permissions', (payload) => superAdminController.handleSaveUserPermissions(payload));
  ipcHandle(ipcMain, 'admin:copy-user-permissions', (payload) => superAdminController.handleCopyUserPermissions(payload));
  ipcHandle(ipcMain, 'admin:get-my-permissions', (payload) => superAdminController.handleGetMyPermissions(payload));

  // ─── Phase 14.5: Module Actions Security ──────────────────────
  ipcHandle(ipcMain, 'admin:get-user-module-permissions', (payload) => superAdminController.handleGetUserModulePermissions(payload));
  ipcHandle(ipcMain, 'admin:save-user-module-permissions', (payload) => superAdminController.handleSaveUserModulePermissions(payload));
  ipcHandle(ipcMain, 'admin:get-my-module-permissions', (payload) => superAdminController.handleGetMyModulePermissions(payload));

  // ─── Phase 14.6: User Activity & Productivity Monitoring ──────
  ipcHandle(ipcMain, 'admin:get-activity-logs', (payload) => superAdminController.handleGetActivityLogs(payload));
  ipcHandle(ipcMain, 'admin:get-user-timeline', (payload) => superAdminController.handleGetUserTimeline(payload));
  ipcHandle(ipcMain, 'admin:get-productivity-metrics', (payload) => superAdminController.handleGetProductivityMetrics(payload));
}
