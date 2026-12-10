// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — IPC Access Guard
// Enforces company access and the Create/Edit/Delete/Export action matrix
// in the main process, where every renderer call enters the backend.
// Hiding buttons in the UI is not enough: the renderer can call any channel.
// ═══════════════════════════════════════════════════════════════

import type { PrismaService } from '../backend/database/prisma.service';

export type GuardAction = 'create' | 'edit' | 'delete' | 'export';

/** Module codes used by the Admin Console action matrix (AdminConsolePage). */
type ModuleCode = 'sales' | 'purchases' | 'inventory' | 'challans' | 'vouchers' | 'accounts' | 'reports';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = any;

interface ChannelRule {
  /** Candidate modules. The call is refused only when EVERY candidate denies the action. */
  modules: (payload: Payload) => ModuleCode[];
  action: GuardAction;
}

const fixed = (m: ModuleCode) => () => [m];

/** Invoice channels carry the document type; sale types belong to the Sale Book, purchase types to the Purchase Book. */
const invoiceModules = (payload: Payload): ModuleCode[] => {
  const type = String(payload?.data?.invoiceType ?? payload?.type ?? payload?.data?.type ?? '');
  if (type.startsWith('SALE')) return ['sales'];
  if (type.startsWith('PURCHASE')) return ['purchases'];
  return ['sales', 'purchases'];
};

const CHANNEL_RULES: Record<string, ChannelRule> = {
  // Sale / Purchase books
  'invoice:create': { modules: invoiceModules, action: 'create' },
  'invoice:update': { modules: invoiceModules, action: 'edit' },
  'invoice:delete': { modules: invoiceModules, action: 'delete' },

  // Stock & packet inventory
  'stock:create': { modules: fixed('inventory'), action: 'create' },
  'stock:import-csv': { modules: fixed('inventory'), action: 'create' },
  'stock:update': { modules: fixed('inventory'), action: 'edit' },
  'stock:delete': { modules: fixed('inventory'), action: 'delete' },
  'stock:save-export-file': { modules: fixed('inventory'), action: 'export' },
  'stock-conversion:create': { modules: fixed('inventory'), action: 'create' },
  'stock-conversion:update': { modules: fixed('inventory'), action: 'edit' },
  'stock-conversion:delete': { modules: fixed('inventory'), action: 'delete' },

  // Challan & memo book
  'challan:create': { modules: fixed('challans'), action: 'create' },
  'challan:update': { modules: fixed('challans'), action: 'edit' },
  'challan:update-status': { modules: fixed('challans'), action: 'edit' },
  'challan:delete': { modules: fixed('challans'), action: 'delete' },

  // Cash, bank, journal & loan vouchers
  'journal:create': { modules: fixed('vouchers'), action: 'create' },
  'journal:delete': { modules: fixed('vouchers'), action: 'delete' },
  'cashbank:create': { modules: fixed('vouchers'), action: 'create' },
  'cashbank:delete': { modules: fixed('vouchers'), action: 'delete' },
  'loan:create': { modules: fixed('vouchers'), action: 'create' },
  'loan:repay': { modules: fixed('vouchers'), action: 'create' },
  'loan:write-off': { modules: fixed('vouchers'), action: 'edit' },
  'loan:delete': { modules: fixed('vouchers'), action: 'delete' },

  // Accounts & masters
  'account:create': { modules: fixed('accounts'), action: 'create' },
  'account:update': { modules: fixed('accounts'), action: 'edit' },
  'account:update-status': { modules: fixed('accounts'), action: 'edit' },
  'account:delete': { modules: fixed('accounts'), action: 'delete' },
  'account-group:create': { modules: fixed('accounts'), action: 'create' },
  'account-group:update': { modules: fixed('accounts'), action: 'edit' },
  'account-group:delete': { modules: fixed('accounts'), action: 'delete' },
  'broker:create': { modules: fixed('accounts'), action: 'create' },
  'broker:update': { modules: fixed('accounts'), action: 'edit' },
  'broker:delete': { modules: fixed('accounts'), action: 'delete' },
  'quality:create': { modules: fixed('accounts'), action: 'create' },
  'quality:update': { modules: fixed('accounts'), action: 'edit' },
  'quality:delete': { modules: fixed('accounts'), action: 'delete' },
  'fy:create': { modules: fixed('accounts'), action: 'create' },
  'fy:update': { modules: fixed('accounts'), action: 'edit' },
  'fy:toggle-closed': { modules: fixed('accounts'), action: 'edit' },
  'fy:delete': { modules: fixed('accounts'), action: 'delete' },
  'company:create': { modules: fixed('accounts'), action: 'create' },
  'company:update': { modules: fixed('accounts'), action: 'edit' },
  'company:delete': { modules: fixed('accounts'), action: 'delete' },

  // Report exports that pass through the main process
  'report:gstr1-json': { modules: fixed('reports'), action: 'export' },
  'system:print-to-pdf': { modules: fixed('reports'), action: 'export' },
  'system:print-pdf-direct': { modules: fixed('reports'), action: 'export' },
  'system:save-file-direct': { modules: fixed('reports'), action: 'export' },
};

/** Channels whose first argument is a bare company id. */
const RAW_COMPANY_ID_CHANNELS = new Set([
  'fy:list',
  'account-group:list',
  'account-group:tree',
  'account-group:seed',
  'broker:list',
  'stock:get-config',
  'stock:shapes-list',
  'company:get',
  'company:delete',
]);

/** Channels that never need a company / action check. */
const EXEMPT_CHANNELS = new Set([
  'auth:login',
  'auth:logout',
  'auth:session',
  'system:ping',
  'system:version',
  'admin:get-my-permissions',
  'admin:get-my-module-permissions',
  'company:list', // filtered on the way out instead
  'company:states',
]);

/** Only the Super Administrator may call these. */
const SUPER_ADMIN_ONLY = (channel: string) =>
  channel === 'company:delete' ||
  (channel.startsWith('admin:') && channel !== 'admin:get-my-permissions' && channel !== 'admin:get-my-module-permissions');

/** Writes recorded in the user activity log (and their activity verb). */
const ACTION_VERB: Record<GuardAction, string> = {
  create: 'CREATE',
  edit: 'UPDATE',
  delete: 'DELETE',
  export: 'EXPORT',
};

/** Page path (hash route) → module, used for downloads started from a page. */
export function moduleForRoute(route: string): ModuleCode | null {
  const path = route.replace(/^#/, '').split('?')[0];
  if (/^\/transactions\/(sales|sale-returns|sale-debit-notes)(\/|$)/.test(path)) return 'sales';
  if (/^\/transactions\/(purchases|purchase-returns|purchase-credit-notes)(\/|$)/.test(path)) return 'purchases';
  if (/^\/inventory\//.test(path)) return 'inventory';
  if (/^\/transactions\/(challans|orders)\//.test(path)) return 'challans';
  if (/^\/vouchers\//.test(path)) return 'vouchers';
  if (/^\/masters\//.test(path)) return 'accounts';
  if (/^\/reports\//.test(path)) return 'reports';
  return null;
}

interface AccessContext {
  userId: number;
  isSuperAdmin: boolean;
  isActive: boolean;
  companyIds: Set<number>;
  denied: Set<string>; // `${moduleCode}:${actionCode}`
  loadedAt: number;
}

interface TrackedSession {
  userId: number;
  sessionToken?: string;
  lastTouch: number;
}

const CONTEXT_TTL_MS = 10_000;
const SESSION_TOUCH_INTERVAL_MS = 60_000;

const toId = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export class IpcAccessGuard {
  private sessions = new Map<number, TrackedSession>();
  private contexts = new Map<number, AccessContext>();

  constructor(private readonly prisma: PrismaService) {}

  // ─── Session tracking (which user is signed in on which window) ──────

  /** Called with every auth channel result so the guard knows who is calling. */
  recordAuth(channel: string, senderId: number, args: Payload[], result: Payload): void {
    if (channel === 'auth:logout') {
      this.sessions.delete(senderId);
      return;
    }
    if (!result || !result.success || !result.data) {
      if (channel === 'auth:session') this.sessions.delete(senderId);
      return;
    }
    const userId = toId(result.data.id);
    if (!userId) return;
    const sessionToken =
      channel === 'auth:login' ? result.data.sessionToken : args[0]?.sessionToken;
    this.sessions.set(senderId, { userId, sessionToken, lastTouch: Date.now() });
    this.contexts.delete(userId);
  }

  getSessionUserId(senderId: number): number | null {
    return this.sessions.get(senderId)?.userId ?? null;
  }

  /** Session tokens of everyone signed in on this PC (used to close them on exit). */
  getTrackedSessionTokens(): string[] {
    return Array.from(this.sessions.values())
      .map((s) => s.sessionToken)
      .filter((t): t is string => !!t);
  }

  /** Forget cached permissions, e.g. after the admin changed them. */
  invalidate(userId?: number): void {
    if (userId) this.contexts.delete(userId);
    else this.contexts.clear();
  }

  /** Keep the session's last-activity time current, so closed apps can be told apart from live ones. */
  private touchSession(senderId: number): void {
    const session = this.sessions.get(senderId);
    if (!session?.sessionToken) return;
    const now = Date.now();
    if (now - session.lastTouch < SESSION_TOUCH_INTERVAL_MS) return;
    session.lastTouch = now;
    this.prisma.userSession
      .updateMany({
        where: { sessionToken: session.sessionToken, isActive: true },
        data: { lastActivityAt: new Date(now) },
      })
      .catch(() => undefined);
  }

  private async loadContext(userId: number): Promise<AccessContext | null> {
    const cached = this.contexts.get(userId);
    if (cached && Date.now() - cached.loadedAt < CONTEXT_TTL_MS) return cached;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isSuperAdmin: true, status: true, isDeleted: true },
    });
    if (!user) return null;

    const ctx: AccessContext = {
      userId,
      isSuperAdmin: user.isSuperAdmin,
      isActive: !user.isDeleted && user.status === 'ACTIVE',
      companyIds: new Set(),
      denied: new Set(),
      loadedAt: Date.now(),
    };

    if (!user.isSuperAdmin) {
      const [access, denied] = await Promise.all([
        this.prisma.userCompanyAccess.findMany({ where: { userId }, select: { companyId: true } }),
        this.prisma.modulePermission.findMany({
          where: { userId, isAllowed: false },
          select: { moduleCode: true, actionCode: true },
        }),
      ]);
      access.forEach((a) => ctx.companyIds.add(a.companyId));
      denied.forEach((d) => ctx.denied.add(`${d.moduleCode}:${d.actionCode}`));
    }

    this.contexts.set(userId, ctx);
    return ctx;
  }

  private companyIdsInPayload(channel: string, args: Payload[]): number[] {
    const first = args[0];
    const ids: number[] = [];
    if (RAW_COMPANY_ID_CHANNELS.has(channel) && (typeof first === 'number' || typeof first === 'string')) {
      const id = toId(first);
      if (id) ids.push(id);
      return ids;
    }
    if (first && typeof first === 'object') {
      if (channel === 'company:update') {
        const id = toId(first.id);
        if (id) ids.push(id);
      }
      const id = toId(first.companyId);
      if (id) ids.push(id);
      // "Copy to other firms" options (accounts, brokers, print templates)
      for (const holder of [first, first.data]) {
        if (holder && Array.isArray(holder.targetCompanyIds)) {
          holder.targetCompanyIds.forEach((t: unknown) => {
            const tid = toId(t);
            if (tid) ids.push(tid);
          });
        }
      }
    }
    return ids;
  }

  private wantsAllCompanies(args: Payload[]): boolean {
    const first = args[0];
    if (!first || typeof first !== 'object') return false;
    return Boolean(first.addAllFirms || first.data?.addAllFirms || first.applyToAllCompanies || first.data?.applyToAllCompanies);
  }

  /**
   * Decide whether a call may proceed.
   * Returns an error message to send back, or null when the call is allowed.
   * Conservative by design: it refuses only what is clearly not granted —
   * a company the user is not assigned to, or an action that was explicitly unticked.
   */
  async check(channel: string, senderId: number, args: Payload[]): Promise<string | null> {
    if (EXEMPT_CHANNELS.has(channel)) return null;

    const userId = this.getSessionUserId(senderId);
    if (!userId) {
      // Nobody has signed in on this window yet (login screen). Only the
      // super-admin-only channels are refused outright.
      return SUPER_ADMIN_ONLY(channel) ? 'Please sign in as the Super Administrator to do this.' : null;
    }

    this.touchSession(senderId);

    const ctx = await this.loadContext(userId);
    if (!ctx) return 'Your user account was not found. Please sign in again.';
    if (!ctx.isActive) return 'Your user account is no longer active. Please contact your Super Administrator.';
    if (ctx.isSuperAdmin) return null;

    if (SUPER_ADMIN_ONLY(channel)) {
      return 'Access restricted to the Super Administrator.';
    }

    // Company access
    const companyIds = this.companyIdsInPayload(channel, args);
    if (companyIds.length > 0 && ctx.companyIds.size === 0) {
      return 'You are not assigned to any company. Ask your Super Administrator to give you access.';
    }
    const blocked = companyIds.find((id) => !ctx.companyIds.has(id));
    if (blocked) {
      return 'You do not have access to this company. Ask your Super Administrator to assign it to you.';
    }
    if (this.wantsAllCompanies(args)) {
      const totalCompanies = await this.prisma.company.count({ where: { isDeleted: false } });
      if (ctx.companyIds.size < totalCompanies) {
        return 'You can only add records to companies you are assigned to. Untick "all firms / companies".';
      }
    }

    // Action matrix (only explicitly unticked actions are refused)
    const rule = CHANNEL_RULES[channel];
    if (rule) {
      const modules = rule.modules(args[0]);
      const allDenied = modules.length > 0 && modules.every((m) => ctx.denied.has(`${m}:${rule.action}`));
      if (allDenied) {
        return `You do not have permission to ${rule.action} records here. Ask your Super Administrator to grant it.`;
      }
    }

    return null;
  }

  /**
   * Can the signed-in user of this window export from the page at `route`?
   * Synchronous (Electron's will-download must be cancelled synchronously), so
   * it uses the permissions already cached by this user's earlier calls.
   */
  canExportFromRouteSync(senderId: number, route: string): boolean {
    const userId = this.getSessionUserId(senderId);
    if (!userId) return true;
    const ctx = this.contexts.get(userId);
    // Refresh in the background for the next export.
    this.loadContext(userId).catch(() => undefined);
    if (!ctx) return true;
    if (!ctx.isActive) return false;
    if (ctx.isSuperAdmin) return true;
    const module = moduleForRoute(route);
    if (!module) return true;
    return !ctx.denied.has(`${module}:export`);
  }

  /** Remove companies the user is not assigned to from list results. */
  async filterResult(channel: string, senderId: number, result: Payload): Promise<Payload> {
    if (channel !== 'company:list') return result;
    if (!result || !result.success || !Array.isArray(result.data)) return result;
    const userId = this.getSessionUserId(senderId);
    if (!userId) return result;
    const ctx = await this.loadContext(userId);
    if (!ctx || ctx.isSuperAdmin) return result;
    return { ...result, data: result.data.filter((c: Payload) => ctx.companyIds.has(Number(c?.id))) };
  }

  /** Record successful data changes and exports in the user activity log. */
  logActivity(channel: string, senderId: number, args: Payload[], result: Payload): void {
    const rule = CHANNEL_RULES[channel];
    if (!rule) return;
    if (!result || (typeof result === 'object' && 'success' in result && !result.success)) return;
    const userId = this.getSessionUserId(senderId);
    if (!userId) return;

    const first = args[0];
    const modules = rule.modules(first);
    const data = result && typeof result === 'object' ? result.data : undefined;
    const entityId =
      toId(data?.id) ?? toId(first && typeof first === 'object' ? first.id : RAW_COMPANY_ID_CHANNELS.has(channel) ? first : null);
    const reference =
      data?.voucherNumber || data?.billNumber || data?.invoiceNumber || data?.stockId || data?.accountName ||
      data?.companyName || data?.qualityName || first?.data?.accountName || first?.filename || '';
    const companyId = toId(first && typeof first === 'object' ? first.companyId : null);
    const verb = ACTION_VERB[rule.action];
    const description =
      `${verb} ${channel.split(':')[0]}${reference ? ` ${String(reference).slice(0, 80)}` : entityId ? ` #${entityId}` : ''}` +
      (companyId ? ` (company #${companyId})` : '');

    this.prisma.activityLog
      .create({
        data: {
          userId,
          action: verb,
          moduleCode: modules[0] ?? null,
          entityType: channel.split(':')[0],
          entityId: entityId ?? null,
          description: description.slice(0, 500),
          ipAddress: '127.0.0.1',
        },
      })
      .catch((err: unknown) => console.error('[IpcAccessGuard] Failed to write activity log:', err));

    this.writeAuditTrail(channel, userId, first, data, companyId);
  }

  /** Record a file export (download / PDF) in the user activity log. */
  logExport(senderId: number, route: string, fileName: string): void {
    const userId = this.getSessionUserId(senderId);
    if (!userId) return;
    const module = moduleForRoute(route) ?? 'reports';
    const page = route.replace(/^#/, '').split('?')[0] || '/';
    this.prisma.activityLog
      .create({
        data: {
          userId,
          action: 'EXPORT',
          moduleCode: module,
          entityType: 'export',
          description: `EXPORT ${String(fileName).slice(0, 200)} from ${page}`.slice(0, 500),
          ipAddress: '127.0.0.1',
        },
      })
      .catch((err: unknown) => console.error('[IpcAccessGuard] Failed to write activity log:', err));
  }

  /**
   * Stock conversions and numbering rules are not covered by the Prisma audit
   * middleware (it only audits invoices/vouchers), so record them here.
   */
  private writeAuditTrail(channel: string, userId: number, first: Payload, data: Payload, companyId: number | null): void {
    let entityType: string | null = null;
    let action: 'CREATE' | 'UPDATE' | 'DELETE' | null = null;
    if (channel === 'stock-conversion:create') { entityType = 'StockConversion'; action = 'CREATE'; }
    else if (channel === 'stock-conversion:update') { entityType = 'StockConversion'; action = 'UPDATE'; }
    else if (channel === 'stock-conversion:delete') { entityType = 'StockConversion'; action = 'DELETE'; }
    if (!entityType || !action || !companyId) return;

    const entityId = toId(data?.id) ?? toId(first?.id) ?? 0;
    this.prisma.auditLog
      .create({
        data: {
          companyId,
          entityType,
          entityId,
          action,
          afterValue: data?.voucherNumber ? { voucherNumber: data.voucherNumber } : undefined,
          userId,
          ipAddress: '127.0.0.1',
          hostname: 'localhost',
        },
      })
      .catch((err: unknown) => console.error('[IpcAccessGuard] Failed to write audit log:', err));
  }

  /** Numbering-rule changes (Settings → Numbering) go through these channels. */
  logSettingChange(channel: string, senderId: number, args: Payload[], result: Payload): void {
    if (channel !== 'stock:save-voucher-config' && channel !== 'stock:save-config') return;
    if (!result || !result.success) return;
    const userId = this.getSessionUserId(senderId);
    const first = args[0];
    const companyId = toId(first?.companyId);
    if (!userId || !companyId) return;
    this.prisma.auditLog
      .create({
        data: {
          companyId,
          entityType: 'VoucherNumberConfig',
          entityId: toId(result.data?.id) ?? 0,
          action: 'UPDATE',
          afterValue: { voucherType: first?.voucherType ?? 'STOCK_ENTRY', ...(first?.data ?? {}) },
          userId,
          ipAddress: '127.0.0.1',
          hostname: 'localhost',
        },
      })
      .catch((err: unknown) => console.error('[IpcAccessGuard] Failed to write audit log:', err));
  }
}
