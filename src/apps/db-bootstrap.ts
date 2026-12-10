// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — First-Run Database Bootstrap
// ═══════════════════════════════════════════════════════════════
// A fresh install points at a MySQL server that has no DIAMO database at all.
// Nothing else in the app creates it: there are no Prisma migrations shipped and
// prisma/seed.ts is a developer script that never runs in the packaged app. So
// on first launch this module creates the database, applies the schema and
// seeds the reference data + Super Admin, leaving the app actually usable.
//
// Runs on the HOST machine only — a CLIENT workstation must never write schema
// to the shared database it connects to.
// ═══════════════════════════════════════════════════════════════
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { app } from 'electron';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { STATE_CODES, HSN_CODES, DEFAULT_ADMIN } from '../shared/constants/seed-data';

/** schema.sql is shipped via extraResources when packaged; read from prisma/ in dev. */
function resolveSchemaSqlPath(): string | null {
  const candidates = [
    path.join(process.resourcesPath || '', 'schema.sql'),
    path.join(app.getAppPath(), 'prisma', 'schema.sql'),
    path.join(process.cwd(), 'prisma', 'schema.sql'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/**
 * Split the generated DDL into individual statements.
 * Safe here because a Prisma-generated schema contains only CREATE TABLE and
 * ALTER TABLE — no stored procedures, triggers or DELIMITER blocks.
 */
function splitSqlStatements(sql: string): string[] {
  return sql
    .split(/;\s*$/m)
    .map((statement) => statement.replace(/^\s*--.*$/gm, '').trim())
    .filter((statement) => statement.length > 0);
}

/**
 * Force every CREATE TABLE onto InnoDB. The app requires transactions, foreign
 * keys and row locking (all the voucher/stock atomic-sequence logic depends on
 * them) — MyISAM silently provides none of these. Because a client PC's MySQL
 * may default to MyISAM (WAMP does), we cannot rely on the server default: we
 * make the engine explicit. Setting it per-statement (rather than a SET SESSION
 * default_storage_engine) is deliberate — Prisma runs statements over a pool, so
 * a session variable would not reliably apply to each CREATE. Statements that
 * already name an engine are left untouched.
 */
function forceInnoDb(statement: string): string {
  if (!/^\s*CREATE TABLE/i.test(statement) || /\bENGINE\s*=/i.test(statement)) {
    return statement;
  }
  // Insert ENGINE=InnoDB right after the closing paren of the column list.
  const closeParen = statement.lastIndexOf(')');
  if (closeParen === -1) return statement;
  return `${statement.slice(0, closeParen + 1)} ENGINE=InnoDB${statement.slice(closeParen + 1)}`;
}

async function seedReferenceData(prisma: PrismaClient): Promise<void> {
  for (const state of STATE_CODES) {
    await prisma.stateCode.upsert({
      where: { stateCode: state.code },
      update: { stateName: state.name },
      create: { stateCode: state.code, stateName: state.name },
    });
  }

  for (const hsn of HSN_CODES) {
    await prisma.hsnCode.upsert({
      where: { hsnCode: hsn.code },
      update: { description: hsn.description, gstPct: hsn.gstPct },
      create: { hsnCode: hsn.code, description: hsn.description, gstPct: hsn.gstPct },
    });
  }

  // Clean up legacy pre-seeded default codes if not linked to any active quality
  try {
    const defaultCodeSet = new Set(HSN_CODES.map((h) => h.code));
    const legacySeedCodes = ['71023920', '71023930', '71042000', '71042010', '71031000', '71039100', '71131110', '71131120', '71131910', '7113'];
    for (const oldCode of legacySeedCodes) {
      if (!defaultCodeSet.has(oldCode)) {
        const isUsed = await prisma.quality.findFirst({ where: { hsnNumber: oldCode, isDeleted: false } });
        if (!isUsed) {
          await prisma.hsnCode.deleteMany({ where: { hsnCode: oldCode } });
        }
      }
    }
  } catch (_cleanupErr) {}

  // Ensure new optional columns exist on qualities table for existing installations
  try {
    const cols = await prisma.$queryRawUnsafe<Array<{ COLUMN_NAME: string }>>(
      `SELECT COLUMN_NAME FROM information_schema.columns WHERE table_name = 'qualities' AND column_name IN ('declaration_text', 'terms_conditions')`
    );
    const existingCols = new Set(cols.map((c) => c.COLUMN_NAME.toLowerCase()));
    if (!existingCols.has('declaration_text')) {
      await prisma.$executeRawUnsafe('ALTER TABLE `qualities` ADD COLUMN `declaration_text` TEXT NULL');
    }
    if (!existingCols.has('terms_conditions')) {
      await prisma.$executeRawUnsafe('ALTER TABLE `qualities` ADD COLUMN `terms_conditions` TEXT NULL');
    }
  } catch (colErr) {
    // Ignore schema update errors if information_schema query is restricted
  }

  // Only create the Super Admin when there is no user at all. Upserting would
  // reset a real administrator's password back to the default on every launch.
  const userCount = await prisma.user.count();
  if (userCount === 0) {
    await prisma.user.create({
      data: {
        userIdHandle: DEFAULT_ADMIN.userIdHandle,
        passwordHash: await bcrypt.hash(DEFAULT_ADMIN.password, 12),
        fullName: DEFAULT_ADMIN.fullName,
        email: DEFAULT_ADMIN.email,
        isSuperAdmin: true,
        status: 'ACTIVE',
      },
    });
    console.log(`[DbBootstrap] Created Super Admin "${DEFAULT_ADMIN.userIdHandle}"`);
  }
}

/**
 * Ensure the configured database exists, has the schema applied and is seeded.
 * Idempotent: on an already-provisioned database this only re-upserts the
 * reference tables. Throws if the database could not be made usable.
 */
export async function ensureDatabaseReady(databaseUrl: string): Promise<void> {
  const parsed = new URL(databaseUrl);
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, '')) || 'diamo_db';

  if (!/^[A-Za-z0-9_$]+$/.test(dbName)) {
    throw new Error(`Refusing to use unsafe database name: ${dbName}`);
  }

  // ─── 1. Create the database ───────────────────────────────
  // Prisma must connect to an existing database, so go via the built-in `mysql`
  // one, which is always present.
  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = '/mysql';
  const adminClient = new PrismaClient({ datasources: { db: { url: adminUrl.toString() } } });
  try {
    await adminClient.$executeRawUnsafe(
      `CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    console.log(`[DbBootstrap] Database "${dbName}" is present`);
  } finally {
    await adminClient.$disconnect();
  }

  // ─── 2. Apply the schema when the database is empty ───────
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ c: bigint | number }>>(
      'SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = ?',
      dbName
    );
    const tableCount = Number(rows?.[0]?.c ?? 0);

    if (tableCount === 0) {
      const schemaPath = resolveSchemaSqlPath();
      if (!schemaPath) {
        throw new Error('schema.sql not found — cannot create the database schema');
      }

      const statements = splitSqlStatements(fs.readFileSync(schemaPath, 'utf-8'));
      console.log(`[DbBootstrap] Empty database — applying ${statements.length} schema statements`);
      for (const statement of statements) {
        await prisma.$executeRawUnsafe(forceInnoDb(statement));
      }
      console.log('[DbBootstrap] Schema applied');
    } else {
      console.log(`[DbBootstrap] Schema already present (${tableCount} tables)`);
    }

    // ─── 3. Seed reference data + Super Admin ───────────────
    await seedReferenceData(prisma);

    // ─── 4. Open LAN access for CLIENT PCs ───────────────────
    // CLIENT PCs connect over the LAN with a dedicated account (`diamo_lan`)
    // that has its own generated password and rights on the DIAMO database
    // only. The HOST's own login (usually root with no password) is never
    // exposed to the network. The password is shown on the HOST's Database
    // setup page and entered once on each CLIENT PC.
    // Non-fatal: a failure here only affects multi-PC (HOST/CLIENT) use.
    try {
      const hostUser = decodeURIComponent(parsed.username) || 'root';
      const lanPassword = getOrCreateLanPassword();
      await ensureLanUser(prisma, dbName, lanPassword);
      await removeLegacyNetworkAccount(prisma, hostUser);
      console.log(`[DbBootstrap] LAN account '${LAN_DB_USER}'@'%' ready (rights on \`${dbName}\` only)`);
    } catch (lanErr) {
      console.warn('[DbBootstrap] Could not set up the LAN account — CLIENT PCs may fail to connect:', lanErr);
    }

    console.log('[DbBootstrap] Database is ready');
  } finally {
    await prisma.$disconnect();
  }
}

/** MySQL account CLIENT PCs use to reach the HOST's database over the LAN. */
export const LAN_DB_USER = 'diamo_lan';

function getLanSecretPath(): string {
  return path.join(app.getPath('userData'), 'lan_db_account.json');
}

/**
 * The LAN account's password: generated once per HOST installation and kept in
 * the HOST's userData folder, so it survives restarts and app updates.
 */
export function getOrCreateLanPassword(): string {
  const secretPath = getLanSecretPath();
  try {
    if (fs.existsSync(secretPath)) {
      const saved = JSON.parse(fs.readFileSync(secretPath, 'utf-8'));
      if (typeof saved?.password === 'string' && saved.password.length >= 12) return saved.password;
    }
  } catch (err) {
    console.warn('[DbBootstrap] LAN account file unreadable — generating a new password:', err);
  }
  // Letters and digits only, so it can be typed on a CLIENT PC and needs no escaping.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(16);
  const password = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  fs.writeFileSync(secretPath, JSON.stringify({ user: LAN_DB_USER, password }, null, 2), { mode: 0o600 });
  return password;
}

/** The LAN login a CLIENT PC must enter, for display on the HOST's setup page. */
export function getLanCredentials(): { user: string; password: string } {
  return { user: LAN_DB_USER, password: getOrCreateLanPassword() };
}

/**
 * Create/refresh the `diamo_lan`@'%' account with rights on the DIAMO database
 * only (no other databases, no user management, no GRANT OPTION). Runs as the
 * local root, which holds the privileges needed for CREATE USER / GRANT.
 * Idempotent — safe on every launch.
 */
async function ensureLanUser(prisma: PrismaClient, dbName: string, password: string): Promise<void> {
  const p = password.replace(/'/g, "''");
  await prisma.$executeRawUnsafe(`CREATE USER IF NOT EXISTS '${LAN_DB_USER}'@'%' IDENTIFIED BY '${p}'`);
  await prisma.$executeRawUnsafe(`ALTER USER '${LAN_DB_USER}'@'%' IDENTIFIED BY '${p}'`);
  await prisma.$executeRawUnsafe(
    `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, ` +
      `CREATE TEMPORARY TABLES, LOCK TABLES ON \`${dbName}\`.* TO '${LAN_DB_USER}'@'%'`
  );
  await prisma.$executeRawUnsafe('FLUSH PRIVILEGES');
}

/**
 * Earlier versions created `<host user>@'%'` (normally root, often with no
 * password) with ALL PRIVILEGES ON *.* WITH GRANT OPTION, exposing the whole
 * server to the network. Remove that account; the HOST itself keeps using
 * `<user>@localhost`.
 */
async function removeLegacyNetworkAccount(prisma: PrismaClient, hostUser: string): Promise<void> {
  if (!hostUser || hostUser === LAN_DB_USER) return;
  const u = hostUser.replace(/'/g, "''");
  const rows = await prisma.$queryRawUnsafe<Array<{ c: bigint | number }>>(
    `SELECT COUNT(*) AS c FROM mysql.user WHERE user = '${u}' AND host = '%'`
  );
  if (Number(rows?.[0]?.c ?? 0) === 0) return;
  await prisma.$executeRawUnsafe(`DROP USER '${u}'@'%'`);
  await prisma.$executeRawUnsafe('FLUSH PRIVILEGES');
  console.log(`[DbBootstrap] Removed legacy network account '${hostUser}'@'%'`);
}
