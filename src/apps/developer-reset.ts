// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Developer tools: reset Super Admin password
// Host PC only, protected by a developer passkey (only its bcrypt hash is stored).
// ═══════════════════════════════════════════════════════════════

import type { IpcMain } from 'electron';
import bcrypt from 'bcryptjs';
import type { PrismaService } from '../backend/database/prisma.service';
import { loadDatabaseConfig } from './mysql-manager';

const DEV_KEY_HASH = '$2a$12$B0UH95WjzbO9vtJ3cRflVu6Tbx238YgsFJ/OtWlQJfK1dhUXCMa4.';

const MAX_WRONG_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000;

let wrongAttempts = 0;
let lockedUntil = 0;

type Result<T> = { success: true; data: T } | { success: false; error: string };

const fail = (error: string): { success: false; error: string } => ({ success: false, error });

/** Returns an error message when the key is refused, or null when it is correct. */
async function checkKey(key: unknown): Promise<string | null> {
  const now = Date.now();
  if (lockedUntil > now) {
    const mins = Math.ceil((lockedUntil - now) / 60000);
    return `Too many wrong keys. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`;
  }
  if (lockedUntil && lockedUntil <= now) {
    lockedUntil = 0;
    wrongAttempts = 0;
  }

  let ok = false;
  if (typeof key === 'string' && key.length > 0 && key.length <= 200) {
    try {
      ok = await bcrypt.compare(key, DEV_KEY_HASH);
    } catch {
      ok = false;
    }
  }
  if (ok) {
    wrongAttempts = 0;
    lockedUntil = 0;
    return null;
  }

  wrongAttempts += 1;
  if (wrongAttempts >= MAX_WRONG_ATTEMPTS) {
    lockedUntil = Date.now() + LOCKOUT_MS;
    wrongAttempts = 0;
    return 'Too many wrong keys. Try again in 5 minutes.';
  }
  return 'Invalid developer key.';
}

function hostOnlyError(): string | null {
  try {
    return loadDatabaseConfig().role === 'HOST'
      ? null
      : 'Developer tools are only available on the main (Host) PC.';
  } catch {
    return 'Developer tools are only available on the main (Host) PC.';
  }
}

export function registerDeveloperResetIpc(ipcMain: IpcMain, prisma: PrismaService): void {
  ipcMain.handle('dev:verify-key', async (_event, payload: { key?: string } | undefined): Promise<Result<unknown>> => {
    try {
      const hostErr = hostOnlyError();
      if (hostErr) return fail(hostErr);
      const keyErr = await checkKey(payload?.key);
      if (keyErr) return fail(keyErr);

      const users = await prisma.user.findMany({
        where: { isSuperAdmin: true, isDeleted: false },
        select: { id: true, userIdHandle: true, fullName: true, email: true, status: true, failedLoginAttempts: true, lastLoginAt: true },
        orderBy: { id: 'asc' },
      });
      return { success: true, data: { superAdmins: users } };
    } catch (err) {
      console.error('[DeveloperReset] verify-key failed:', err instanceof Error ? err.message : 'unknown error');
      return fail('Could not complete the request. Please try again.');
    }
  });

  ipcMain.handle(
    'dev:reset-superadmin',
    async (_event, payload: { key?: string; userId?: number; newPassword?: string } | undefined): Promise<Result<unknown>> => {
      try {
        const hostErr = hostOnlyError();
        if (hostErr) return fail(hostErr);
        const keyErr = await checkKey(payload?.key);
        if (keyErr) return fail(keyErr);

        const userId = Number(payload?.userId);
        if (!Number.isInteger(userId) || userId <= 0) return fail('Select a Super Admin user.');

        const newPassword = payload?.newPassword;
        if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
          return fail('New password must be at least 8 characters.');
        }
        if (!/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
          return fail('New password must contain at least one letter and one digit.');
        }

        const target = await prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, userIdHandle: true, isSuperAdmin: true, isDeleted: true },
        });
        if (!target || !target.isSuperAdmin || target.isDeleted) {
          return fail('The selected user is not a Super Admin.');
        }

        const salt = await bcrypt.genSalt(10);
        const passwordHash = await bcrypt.hash(newPassword, salt);
        const now = new Date();

        await prisma.user.update({
          where: { id: target.id },
          data: {
            passwordHash,
            failedLoginAttempts: 0,
            status: 'ACTIVE',
            lastPasswordChange: now,
          },
        });

        try {
          await prisma.userSession.updateMany({
            where: { userId: target.id, isActive: true },
            data: { isActive: false, logoutAt: now },
          });
        } catch (err) {
          console.error('[DeveloperReset] Failed to end sessions:', err instanceof Error ? err.message : 'unknown error');
        }

        try {
          await prisma.activityLog.create({
            data: {
              userId: target.id,
              action: 'PASSWORD_RESET',
              moduleCode: 'auth',
              entityType: 'User',
              entityId: target.id,
              description: 'Super Admin password reset via developer tools on the Host PC',
              ipAddress: '127.0.0.1',
            },
          });
        } catch (err) {
          console.error('[DeveloperReset] Failed to write activity log:', err instanceof Error ? err.message : 'unknown error');
        }

        return { success: true, data: { userIdHandle: target.userIdHandle } };
      } catch (err) {
        console.error('[DeveloperReset] reset-superadmin failed:', err instanceof Error ? err.message : 'unknown error');
        return fail('Could not reset the password. Please try again.');
      }
    },
  );
}
