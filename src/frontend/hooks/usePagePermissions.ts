// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Page Permissions Zustand Store
// Tracks which pages the current user can access
// ═══════════════════════════════════════════════════════════════

import { create } from 'zustand';
import { PAGE_REGISTRY } from '../config/page-registry';

const REGISTERED_URIS = PAGE_REGISTRY.map((p) => p.uri);

interface PagePermissionsState {
  isSuperAdmin: boolean;
  allowedPages: string[];
  isLoaded: boolean;
  setPermissions: (isSuperAdmin: boolean, allowedPages: string[]) => void;
  canAccess: (pageUri: string) => boolean;
  reset: () => void;
}

export const usePagePermissions = create<PagePermissionsState>()((set, get) => ({
  isSuperAdmin: false,
  allowedPages: [],
  isLoaded: false,

  setPermissions: (isSuperAdmin, allowedPages) =>
    set({ isSuperAdmin, allowedPages, isLoaded: true }),

  canAccess: (pageUri: string) => {
    const state = get();
    // Super Admin bypasses all page restrictions
    if (state.isSuperAdmin) return true;
    // If permissions haven't loaded yet, allow transient check
    if (!state.isLoaded) return true;
    // If user is not super admin and has 0 allowed pages, deny access
    if (state.allowedPages.length === 0) return false;
    const uri = pageUri.split('?')[0];
    if (state.allowedPages.includes(uri)) return true;
    // USR-03: a sub-path that is itself a registered page (e.g. /dashboard/analytics
    // under /dashboard) needs its own tick. Use the most specific registered page
    // that covers this URI (e.g. /transactions/sales for /transactions/sales/new).
    const owner = REGISTERED_URIS
      .filter((u) => uri === u || uri.startsWith(u + '/'))
      .sort((a, b) => b.length - a.length)[0];
    if (owner) return state.allowedPages.includes(owner);
    // Unregistered URI: fall back to prefix matching on the allowed pages
    return state.allowedPages.some((allowed) =>
      uri === allowed || uri.startsWith(allowed + '/')
    );
  },

  reset: () => set({ isSuperAdmin: false, allowedPages: [], isLoaded: false }),
}));
