// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Module Action Permissions Zustand Store
// Tracks fine-grained CRUD action access (create, edit, delete, export, print)
// ═══════════════════════════════════════════════════════════════

import { create } from 'zustand';

export type ActionCode = 'view' | 'create' | 'edit' | 'delete' | 'export' | 'print';

export interface ActionPermItem {
  moduleCode: string;
  actionCode: string;
}

interface ModulePermissionsState {
  isSuperAdmin: boolean;
  allowedActions: ActionPermItem[];
  /** Actions explicitly unticked in the permission matrix. */
  deniedActions: ActionPermItem[];
  isLoaded: boolean;
  setModulePermissions: (isSuperAdmin: boolean, actions: ActionPermItem[], denied?: ActionPermItem[]) => void;
  canDo: (moduleCode: string, actionCode: ActionCode) => boolean;
  reset: () => void;
}

export const useModulePermissions = create<ModulePermissionsState>()((set, get) => ({
  isSuperAdmin: false,
  allowedActions: [],
  deniedActions: [],
  isLoaded: false,

  setModulePermissions: (isSuperAdmin, allowedActions, deniedActions = []) =>
    set({ isSuperAdmin, allowedActions, deniedActions, isLoaded: true }),

  canDo: (moduleCode: string, actionCode: ActionCode) => {
    const state = get();
    // Super Admin bypasses all action restrictions
    if (state.isSuperAdmin) return true;
    if (!state.isLoaded) return true;
    // Actions are allowed by default; only an explicitly unticked action is refused.
    // This is the same rule the backend enforces (src/apps/ipc-access-guard.ts).
    return !state.deniedActions.some((a) => a.moduleCode === moduleCode && a.actionCode === actionCode);
  },

  reset: () => set({ isSuperAdmin: false, allowedActions: [], deniedActions: [], isLoaded: false }),
}));
