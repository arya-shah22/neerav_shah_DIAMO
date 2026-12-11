// ═══════════════════════════════════════════════════════════════
// CRITICAL: Set DATABASE_URL SYNCHRONOUSLY before any import
// PrismaClient reads process.env.DATABASE_URL at constructor time
// (during module evaluation). If it's not set by then, Prisma throws
// "Environment variable not found: DATABASE_URL" immediately.
// This MUST run before any import that touches @prisma/client.
// ═══════════════════════════════════════════════════════════════
const _fs = require('fs');
const _path = require('path');
const _electron = require('electron');

function _loadDatabaseUrlSync(): string {
  // 1. Prioritize database_config.json if saved
  try {
    const configPath = _path.join(_electron.app.getPath('userData'), 'database_config.json');
    if (_fs.existsSync(configPath)) {
      // Strip a UTF-8 BOM (Notepad adds one) before parsing.
      const config = JSON.parse(String(_fs.readFileSync(configPath, 'utf-8')).replace(/^﻿/, ''));
      if (config.role === 'CLIENT') {
        const userPass = config.dbPass ? `${config.dbUser}:${config.dbPass}` : config.dbUser;
        return `mysql://${userPass}@${config.hostIp}:${config.hostPort}/${config.dbName}`;
      }
      const userPass = config.dbPass ? `${config.dbUser}:${config.dbPass}` : config.dbUser;
      if (process.platform === 'win32') {
        return `mysql://${userPass}@127.0.0.1:${config.hostPort || 3306}/${config.dbName || 'diamo_db'}`;
      }
      return `mysql://${userPass}@localhost/${config.dbName || 'diamo_db'}?socket=/tmp/mysql_diamo.sock`;
    }
  } catch (e) {
    console.error('[Banner] Error loading database_config.json:', e);
  }

  // 2. Fallback to process.env.DATABASE_URL
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }

  // 3. Hardcoded fallback — safe default for local MySQL
  if (process.platform === 'win32') {
    return 'mysql://root:@127.0.0.1:3306/diamo_db';
  }
  return 'mysql://root:@localhost/diamo_db?socket=/tmp/mysql_diamo.sock';
}

if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = _loadDatabaseUrlSync();
  console.log('[Main] DATABASE_URL set synchronously before module loading');
}

// ─── Now safe to import modules that depend on DATABASE_URL ───
import 'reflect-metadata';
import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import path from 'path';
import { randomUUID } from 'crypto';
import { registerIpcHandlers, registerSetupIpcHandlers, getAccessGuard } from './ipc-handlers';
import {
  loadDatabaseConfig,
  saveDatabaseConfig,
  ensureEmbeddedMySQLRunning,
  getConnectionString,
  stopEmbeddedMySQL,
  getDatabaseConfigLoadError,
} from './mysql-manager';
import { ensureDatabaseReady } from './db-bootstrap';
import { startHostDiscoveryBeacon, stopLanDiscovery, discoverHostsOnLan } from './lan-discovery';
import { startLanUpdateServer, stopLanUpdateServer, autoPublishUpdate, LAN_UPDATE_PORT } from './lan-update-server';

// Keep a global reference to prevent garbage collection
let mainWindow: BrowserWindow | null = null;

// ─── Single instance (APP-01) ────────────────────────────────────
// A second launch normally just focuses the running window. But when the
// previous instance is still shutting down (exit backup, stopping MySQL) the
// lock is still held, and the new launch used to quit at once — and even run
// the exit-backup hook — so the app "flashed and closed". The closing instance
// now leaves a marker file; a new launch that sees it waits for the lock.
const CLOSING_MARKER_MAX_AGE_MS = 2 * 60 * 1000;
const LOCK_WAIT_MS = 30 * 1000;

function closingMarkerPath(): string {
  return path.join(app.getPath('userData'), '.diamo-closing');
}

function previousInstanceIsClosing(): boolean {
  try {
    const stat = _fs.statSync(closingMarkerPath());
    return Date.now() - stat.mtimeMs < CLOSING_MARKER_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/** True once this process owns the single-instance lock. */
let hasInstanceLock = false;

const instanceLockReady: Promise<boolean> = (async () => {
  if (app.requestSingleInstanceLock()) return true;
  if (!previousInstanceIsClosing()) return false; // another live instance: it gets focused
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (app.requestSingleInstanceLock()) return true;
  }
  return false;
})();

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

const isDev = !app.isPackaged;
const VITE_DEV_SERVER_URL = 'http://localhost:5173';

import { autoUpdater } from 'electron-updater';

// Configure autoUpdater log output & download strategy
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

function safeSend(channel: string, ...args: any[]): void {
  try {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(channel, ...args);
    }
  } catch (err) {
    // Ignore frame lifecycle / disposal errors during hot reloads or window closure
  }
}

function setupAutoUpdater(): void {
  if (isDev) return;

  // The source repo is private, so GitHub's release feed is unreachable from an
  // installed app. A CLIENT therefore updates from its HOST over the LAN: the
  // HOST publishes an installer and serves it as a generic electron-updater feed.
  try {
    const dbConfig = loadDatabaseConfig();
    if (dbConfig.role === 'CLIENT' && dbConfig.hostIp) {
      autoUpdater.setFeedURL({
        provider: 'generic',
        url: `http://${dbConfig.hostIp}:${LAN_UPDATE_PORT}/`,
      } as any);
      console.log(`[AutoUpdater] CLIENT update feed -> http://${dbConfig.hostIp}:${LAN_UPDATE_PORT}/`);
    }
  } catch (feedErr) {
    console.error('[AutoUpdater] Could not configure update feed:', feedErr);
  }

  autoUpdater.on('update-available', (info: any) => {
    console.log(`[AutoUpdater] Update available: v${info.version}`);
    safeSend('app:update-available', info);
  });

  autoUpdater.on('update-downloaded', (info: any) => {
    console.log(`[AutoUpdater] Update downloaded: v${info.version}`);
    safeSend('app:update-downloaded', info);
  });

  autoUpdater.on('error', (err: any) => {
    console.error(`[AutoUpdater] Error: ${err.message}`);
  });

  // Check for updates automatically in production
  autoUpdater.checkForUpdatesAndNotify().catch((err: any) => {
    console.error('[AutoUpdater] Failed to check for updates:', err);
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1920,
    height: 1080,
    minWidth: 1366,
    minHeight: 768,
    title: 'DIAMO ERP',
    icon: path.join(__dirname, '../../resources/icons/icon.png'),
    show: false, // Show after ready-to-show to prevent flash
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
  });

  // Show window when ready (prevents white flash)
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    mainWindow?.focus();
    setupAutoUpdater();
  });

  // Fallback: Ensure window displays even if ready-to-show is delayed
  setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }, 1000);

  // Load the app
  if (isDev) {
    mainWindow.loadURL(VITE_DEV_SERVER_URL).catch(() => {
      console.log('[Main] Dev server not responding on port 5173 — loading built renderer');
      mainWindow?.loadFile(path.join(__dirname, '../renderer/index.html'));
    });
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // CSV/XLSX exports built in the page are saved as downloads. Refuse them for a
  // user whose Export action is unticked for that page's module (USR-02), and
  // record allowed exports in the activity log (USR-06).
  mainWindow.webContents.session.on('will-download', (event, item, contents) => {
    const guard = getAccessGuard();
    if (!guard || !contents) return;
    let route = '';
    try {
      const url = contents.getURL();
      route = url.includes('#') ? url.slice(url.indexOf('#') + 1) : '';
    } catch {
      route = '';
    }
    if (!guard.canExportFromRouteSync(contents.id, route)) {
      event.preventDefault();
      dialog.showMessageBox({
        type: 'warning',
        title: 'Export not permitted',
        message: 'You do not have permission to export from this page.',
        detail: 'Ask your Super Administrator to tick Export for this module.',
      }).catch(() => undefined);
      return;
    }
    guard.logExport(contents.id, route, item.getFilename());
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

import { bootstrapNestApp } from '../backend/main';
import { INestApplicationContext } from '@nestjs/common';
import { BackupService } from '../backend/modules/backup/backup.service';
import { CompanyController } from '../backend/modules/company/company.controller';

export let nestApp: INestApplicationContext | null = null;

async function runStartupBackupChecks(nestContext: INestApplicationContext) {
  try {
    const backupService = nestContext.get(BackupService);
    const companyController = nestContext.get(CompanyController);
    const companiesRes = await companyController.handleList();

    if (companiesRes && companiesRes.success && Array.isArray(companiesRes.data)) {
      let startupBackupTriggered = false;
      for (const company of companiesRes.data) {
        const companyId = company.id;
        const settings = await backupService.getSettings(companyId);
        if (!settings.backupEnabled) continue;

        // Start snapshot: Trigger ONLY ONCE for the entire application startup
        if ((settings.backupMode === 'START_END' || settings.backupMode === 'BOTH') && !startupBackupTriggered) {
          console.log(`[Backup] Running automated startup backup...`);
          await backupService.createBackup(companyId, 'AUTO', 'Automatic startup database snapshot');
          startupBackupTriggered = true;
          safeSend('backup:completed');
        }

        // Missed schedule catch-up run check: only if mode is SCHEDULE or BOTH
        if (settings.backupMode === 'SCHEDULE' || settings.backupMode === 'BOTH') {
          if (settings.frequency === 'NONE') continue;
          const history = await backupService.getBackupHistory(companyId);
          const lastBackup = history.find(h => h.backupType === 'AUTO' || h.backupType === 'SCHEDULED');
          
          let shouldBackup = false;
          const now = new Date();

          if (!lastBackup) {
            shouldBackup = true;
          } else {
            const lastDate = new Date(lastBackup.createdAt);
            const diffMs = now.getTime() - lastDate.getTime();
            const diffDays = diffMs / (1000 * 60 * 60 * 24);

            if (settings.frequency === 'DAILY' && diffDays >= 1) {
              shouldBackup = true;
            } else if (settings.frequency === 'WEEKLY' && diffDays >= 7) {
              shouldBackup = true;
            } else if (settings.frequency === 'MONTHLY' && diffDays >= 30) {
              shouldBackup = true;
            }
          }

          if (shouldBackup) {
            console.log(`[Backup] Missed scheduled backup detected for company ${companyId}. Running catch-up...`);
            await backupService.createBackup(companyId, 'SCHEDULED', 'Offline scheduled catch-up backup on launch');
            safeSend('backup:completed');
          }
        }
      }
    }
  } catch (err) {
    console.error(`[Backup] Startup check failed: ${(err as Error).message}`);
  }
}

async function runActiveScheduledBackupChecks(nestContext: INestApplicationContext) {
  try {
    const backupService = nestContext.get(BackupService);
    const companyController = nestContext.get(CompanyController);
    const companiesRes = await companyController.handleList();

    if (companiesRes && companiesRes.success && Array.isArray(companiesRes.data)) {
      const now = new Date();
      const currentHours = String(now.getHours()).padStart(2, '0');
      const currentMinutes = String(now.getMinutes()).padStart(2, '0');
      const currentTimeStr = `${currentHours}:${currentMinutes}`;

      let scheduledBackupTriggered = false;
      for (const company of companiesRes.data) {
        const companyId = company.id;
        const settings = await backupService.getSettings(companyId);
        if (!settings.backupEnabled) continue;

        // Schedule check: only if mode is SCHEDULE or BOTH
        if (settings.backupMode !== 'SCHEDULE' && settings.backupMode !== 'BOTH') continue;
        if (settings.frequency === 'NONE') continue;

        // Check if current time matches scheduled time
        if (settings.executionTime === currentTimeStr && !scheduledBackupTriggered) {
          const history = await backupService.getBackupHistory(companyId);
          
          // Check if backup was already triggered in the last 10 minutes to prevent double-firing in the same minute
          const recentBackup = history.find(h => {
            const timeDiffMs = now.getTime() - new Date(h.createdAt).getTime();
            return timeDiffMs < 10 * 60 * 1000 && (h.backupType === 'SCHEDULED' || h.backupType === 'AUTO');
          });

          if (!recentBackup) {
            console.log(`[Backup] Running automated background scheduled backup...`);
            await backupService.createBackup(companyId, 'SCHEDULED', 'Automated background scheduled backup');
            scheduledBackupTriggered = true;
            safeSend('backup:completed');
          }
        }
      }
    }
  } catch (err) {
    console.error(`[Backup] Active background check failed: ${(err as Error).message}`);
  }
}

app.whenReady().then(async () => {
  hasInstanceLock = await instanceLockReady;
  if (!hasInstanceLock) {
    // Another DIAMO ERP window is open and has been focused. Exit without the
    // quit hooks (no exit backup, no stopping the other instance's database).
    app.exit(0);
    return;
  }
  try {
    _fs.unlinkSync(closingMarkerPath());
  } catch {
    // no marker left by a previous shutdown
  }

  // Create default .env in userData if missing (for future edits by client)
  try {
    const fs = require('fs');
    const userEnvPath = path.join(app.getPath('userData'), '.env');
    if (!fs.existsSync(userEnvPath)) {
      const defaultEnvContent = [
        '# DIAMO ERP Configuration',
        `DATABASE_URL="${process.env.DATABASE_URL}"`,
        'NODE_ENV="production"',
        '',
      ].join('\n');
      try {
        fs.writeFileSync(userEnvPath, defaultEnvContent, 'utf-8');
        console.log('[Main] Created default .env at:', userEnvPath);
      } catch (writeErr) {
        console.error('[Main] Could not create default .env file:', writeErr);
      }
    }
  } catch (err) {
    console.error('[Main] .env setup error:', err);
  }

  if (app.isPackaged) {
    try {
      const fs = require('fs');
      const candidateDirs = [
        path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', '.prisma', 'client'),
        path.join(process.resourcesPath, 'node_modules', '.prisma', 'client'),
        path.join(process.resourcesPath, 'node_modules', '@prisma', 'client'),
      ];

      for (const dir of candidateDirs) {
        if (fs.existsSync(dir)) {
          const files = fs.readdirSync(dir);
          let engineFile: string | undefined;

          if (process.platform === 'win32') {
            // Strictly match Windows query engine binaries (.dll / .dll.node) and ignore macOS/Linux binaries
            engineFile = files.find((f: string) => 
              f.includes('query_engine') && 
              (f.includes('windows') || f.endsWith('.dll') || f.endsWith('.dll.node')) &&
              !f.endsWith('.dylib') && !f.endsWith('.dylib.node') && !f.endsWith('.so') && !f.endsWith('.so.node')
            );
          } else if (process.platform === 'darwin') {
            // Strictly match macOS query engine binaries (.dylib / .dylib.node)
            engineFile = files.find((f: string) => 
              f.includes('query_engine') && 
              (f.includes('darwin') || f.endsWith('.dylib') || f.endsWith('.dylib.node')) &&
              !f.endsWith('.dll') && !f.endsWith('.dll.node') && !f.endsWith('.so') && !f.endsWith('.so.node')
            );
          } else {
            // Strictly match Linux query engine binaries (.so / .so.node)
            engineFile = files.find((f: string) => 
              f.includes('query_engine') && 
              (f.includes('linux') || f.includes('debian') || f.endsWith('.so') || f.endsWith('.so.node')) &&
              !f.endsWith('.dll') && !f.endsWith('.dll.node') && !f.endsWith('.dylib') && !f.endsWith('.dylib.node')
            );
          }

          if (engineFile) {
            process.env.PRISMA_QUERY_ENGINE_LIBRARY = path.join(dir, engineFile);
            console.log(`[Main] Explicitly configured Prisma Query Engine (${process.platform}) at: ${process.env.PRISMA_QUERY_ENGINE_LIBRARY}`);
            break;
          }
        }
      }
    } catch (engineErr) {
      console.error('[Main] Failed to configure Prisma Query Engine path:', engineErr);
    }
  }

  // Start embedded MySQL (if in HOST mode) and LAN Discovery
  let databaseReady = true;
  let databaseBootstrapError: string | null = null;
  try {
    const dbConfig = loadDatabaseConfig();

    // CLIENT mode: the host's LAN IP can change (DHCP lease, router/network
    // restart), which would leave the cached hostIp pointing at a dead address.
    // When autoDiscover is on, re-run LAN discovery at startup and adopt the
    // host's CURRENT advertised IP before we build the connection string — this
    // runs before NestJS/Prisma connect below, so the fresh IP is used.
    if (dbConfig.role === 'CLIENT' && dbConfig.isConfigured && dbConfig.autoDiscover) {
      try {
        const hosts = await discoverHostsOnLan(3000);
        if (hosts.length > 0) {
          // LAN-06: follow the SAME host installation, never just the first beacon.
          // 1. A known host id must match exactly (its IP may have changed).
          // 2. Without an id yet, match the cached IP; only a single host on the
          //    network may be adopted when the cached IP is gone.
          let match = dbConfig.hostInstallId
            ? hosts.find((h) => h.installId === dbConfig.hostInstallId)
            : hosts.find((h) => h.ip === dbConfig.hostIp) || (hosts.length === 1 ? hosts[0] : undefined);
          if (!match && !dbConfig.hostInstallId) {
            console.warn(
              `[Main] CLIENT auto-discovery found ${hosts.length} hosts and none at ${dbConfig.hostIp}; keeping the cached host.`
            );
          } else if (!match) {
            console.warn('[Main] CLIENT auto-discovery did not find the configured host installation; keeping the cached host.');
          }
          if (match) {
            const changed =
              match.ip !== dbConfig.hostIp ||
              match.port !== dbConfig.hostPort ||
              (!!match.installId && match.installId !== dbConfig.hostInstallId);
            if (changed) {
              console.log(
                `[Main] CLIENT auto-discovery updated host ${dbConfig.hostIp}:${dbConfig.hostPort} -> ${match.ip}:${match.port}`
              );
              dbConfig.hostIp = match.ip;
              dbConfig.hostPort = match.port;
              if (match.installId) dbConfig.hostInstallId = match.installId;
              saveDatabaseConfig(dbConfig);
            }
          }
        } else {
          console.warn('[Main] CLIENT auto-discovery found no host beacon; using cached hostIp', dbConfig.hostIp);
        }
      } catch (discErr) {
        console.warn('[Main] CLIENT auto-discovery failed; using cached hostIp:', discErr);
      }
    }

    process.env.DATABASE_URL = getConnectionString(dbConfig);

    if (dbConfig.role === 'HOST' && dbConfig.isConfigured) {
      databaseReady = await ensureEmbeddedMySQLRunning(dbConfig);

      // Create the database, apply the schema and seed the Super Admin on first
      // run. HOST only — a CLIENT must not write schema to the shared database.
      if (databaseReady) {
        try {
          await ensureDatabaseReady(process.env.DATABASE_URL as string);
        } catch (bootstrapErr) {
          console.error('[Main] Database bootstrap failed:', bootstrapErr);
          databaseBootstrapError = (bootstrapErr as Error)?.message || String(bootstrapErr);
        }
      }

      // Each HOST installation advertises a stable id so CLIENTs can tell two
      // DIAMO hosts on the same network apart (LAN-06).
      if (!dbConfig.installId) {
        dbConfig.installId = randomUUID();
        saveDatabaseConfig(dbConfig);
      }
      startHostDiscoveryBeacon(dbConfig.hostPort, dbConfig.installId);
      // Serve published installers so LAN CLIENTs can auto-update from this HOST.
      startLanUpdateServer();
      // If the installer for this build is still sitting in Downloads/Desktop,
      // start sharing it automatically — installing the update on the HOST is
      // then the only step needed to roll it out to every CLIENT.
      autoPublishUpdate()
        .then((published) => {
          if (published) console.log(`[LanUpdate] Auto-published v${published.version} for LAN clients`);
        })
        .catch((autoErr) => console.warn('[LanUpdate] Auto-publish failed:', autoErr));
    }
  } catch (dbInitErr) {
    console.error('[Main] Embedded DB / LAN discovery initialization error:', dbInitErr);
    databaseReady = false;
  }

  // 1. Create main window immediately so app launches instantly.
  registerSetupIpcHandlers(ipcMain);
  createWindow();

  // Tell the user plainly when no database server could be provided — otherwise
  // they are left at a login screen that can never succeed.
  // LAN-01: the settings file exists but could not be read — say so plainly
  // instead of silently starting with default settings.
  const configLoadError = getDatabaseConfigLoadError();
  if (configLoadError) {
    dialog.showMessageBox({
      type: 'warning',
      title: 'DIAMO ERP – Database Settings',
      message: 'The database connection settings could not be read.',
      detail: configLoadError,
    }).catch(() => undefined);
  }

  if (!databaseReady) {
    dialog.showErrorBox(
      'DIAMO ERP – Database Not Available',
      'DIAMO ERP could not start or reach a local MySQL database server.\n\n' +
        'Install MySQL or MariaDB (or start your existing XAMPP/WAMP MySQL service), then reopen DIAMO ERP.\n\n' +
        'Expected server: 127.0.0.1:3306'
    );
  } else if (databaseBootstrapError) {
    dialog.showErrorBox(
      'DIAMO ERP – Database Setup Failed',
      `The database server is running, but DIAMO ERP could not prepare its database.\n\n${databaseBootstrapError}`
    );
  }

  // 2. Initialize NestJS backend modules context safely
  try {
    nestApp = await bootstrapNestApp();
    registerIpcHandlers(ipcMain, nestApp);
  } catch (backendErr: any) {
    console.error('[Main] NestJS backend initialization failed:', backendErr);
    dialog.showErrorBox(
      'DIAMO ERP – Initialization Error',
      `Failed to initialize database connection or backend services:\n\n${backendErr?.stack || backendErr?.message || backendErr}`
    );
  }

  // Run startup catch-up checks 10 seconds after launching to keep load times fast
  setTimeout(() => {
    if (nestApp) {
      runStartupBackupChecks(nestApp);
    }
  }, 10000);

  // Check scheduled clock backup targets every 60 seconds
  setInterval(() => {
    if (nestApp) {
      runActiveScheduledBackupChecks(nestApp);
    }
  }, 60000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// ─── Shutdown (APP-01 / BAK-02) ──────────────────────────────────
// Electron does not wait for an async before-quit handler, so the exit backup
// used to be cut off — and the embedded MySQL was stopped BEFORE the backup
// ran. Quitting is now held until the backup has finished (or timed out),
// and only then are the LAN services and MySQL stopped.
const EXIT_BACKUP_TIMEOUT_MS = 2 * 60 * 1000;
let quitSequenceStarted = false;
let quitSequenceDone = false;

async function runExitBackup(): Promise<void> {
  if (!nestApp) return;
  try {
    const backupService = nestApp.get(BackupService);
    const companyController = nestApp.get(CompanyController);
    const companiesRes = await companyController.handleList();

    if (companiesRes && companiesRes.success && Array.isArray(companiesRes.data)) {
      for (const company of companiesRes.data) {
        const settings = await backupService.getSettings(company.id);
        if (settings.backupEnabled && (settings.backupMode === 'START_END' || settings.backupMode === 'BOTH' || settings.backupOnExit)) {
          console.log(`[Backup] Running exit backup...`);
          await backupService.createBackup(company.id, 'AUTO', 'Automatic exit database snapshot');
          console.log(`[Backup] Exit backup finished.`);
          break; // one whole-database snapshot is enough
        }
      }
    }
  } catch (err) {
    // Ignore database disconnects during shutdown
    const msg = (err as Error).message || '';
    if (!msg.includes('shutdown') && !msg.includes("Can't reach database server")) {
      console.error(`[Backup] Exit backup failed: ${msg}`);
    }
  }
}

/** USR-07: stamp the last-activity time of sessions signed in on this PC. */
async function stampSessionsOnExit(): Promise<void> {
  const guard = getAccessGuard();
  if (!guard || !nestApp) return;
  const tokens = guard.getTrackedSessionTokens();
  if (tokens.length === 0) return;
  try {
    const { PrismaService } = require('../backend/database/prisma.service');
    const prisma = nestApp.get(PrismaService);
    await prisma.userSession.updateMany({
      where: { sessionToken: { in: tokens }, isActive: true },
      data: { lastActivityAt: new Date() },
    });
  } catch (err) {
    console.error('[Main] Could not update sessions on exit:', err);
  }
}

app.on('before-quit', (event) => {
  // A launch that never got the instance lock owns nothing to shut down.
  if (!hasInstanceLock || quitSequenceDone) return;
  event.preventDefault();
  if (quitSequenceStarted) return;
  quitSequenceStarted = true;

  // Tell a new launch that this instance is still closing (see APP-01).
  try {
    _fs.writeFileSync(closingMarkerPath(), String(process.pid), 'utf-8');
  } catch {
    // best effort
  }

  const work = (async () => {
    await stampSessionsOnExit();
    await runExitBackup();
  })();
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, EXIT_BACKUP_TIMEOUT_MS));

  Promise.race([work, timeout])
    .catch(() => undefined)
    .finally(() => {
      try {
        stopLanDiscovery();
        stopLanUpdateServer();
        stopEmbeddedMySQL();
      } catch (_e) {}
      quitSequenceDone = true;
      app.quit();
    });
});
