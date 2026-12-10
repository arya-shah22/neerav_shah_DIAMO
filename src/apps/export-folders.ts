// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Approved Export Folders
// The renderer may only write report files into folders the user chose
// in a dialog (or approved when asked) and the app's own folders.
// ═══════════════════════════════════════════════════════════════

import fs from 'fs';
import os from 'os';
import path from 'path';
import { app, dialog, BrowserWindow } from 'electron';

/** File types the export channels may write or open. */
const EXPORT_EXTENSIONS = new Set(['.pdf', '.csv', '.xlsx', '.xls', '.excel', '.json', '.txt', '.html', '.sql']);

function storePath(): string {
  return path.join(app.getPath('userData'), 'approved_export_folders.json');
}

function normalize(dir: string): string {
  return path.resolve(dir).replace(/[\\/]+$/, '').toLowerCase();
}

/** Folders the app itself uses; always allowed. */
function builtInFolders(): string[] {
  const docs = path.join(os.homedir(), 'Documents');
  return [
    path.join(docs, 'DIAMO_Auto_Exports'),
    path.join(docs, 'DIAMO_Backups'),
    path.join(docs, 'DIAMO_Exports'),
    app.getPath('userData'),
  ];
}

function readApproved(): string[] {
  try {
    const raw = fs.readFileSync(storePath(), 'utf-8').replace(/^﻿/, '');
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((d) => typeof d === 'string') : [];
  } catch {
    return [];
  }
}

/** Remember a folder the user picked in a dialog or approved explicitly. */
export function approveExportFolder(dir: string): void {
  if (!dir) return;
  const list = readApproved();
  const key = normalize(dir);
  if (list.some((d) => normalize(d) === key)) return;
  list.push(path.resolve(dir));
  try {
    fs.writeFileSync(storePath(), JSON.stringify(list, null, 2), 'utf-8');
  } catch (err) {
    console.error('[ExportFolders] Could not save approved folders:', err);
  }
}

function isInside(target: string, root: string): boolean {
  const t = normalize(target);
  const r = normalize(root);
  return t === r || t.startsWith(r + path.sep.toLowerCase()) || t.startsWith(r + '/');
}

export function isApprovedFolder(dir: string): boolean {
  return [...builtInFolders(), ...readApproved()].some((root) => isInside(dir, root));
}

/** Resolve the renderer's folder text (e.g. "Documents/DIAMO_Auto_Exports") to an absolute path. */
export function resolveExportDir(targetPath: string): string {
  let fullDir = String(targetPath || '').trim();
  if (/^Documents([\\/]|$)/i.test(fullDir)) {
    fullDir = path.join(os.homedir(), 'Documents', fullDir.replace(/^Documents[\\/]?/i, ''));
  } else if (/^Desktop([\\/]|$)/i.test(fullDir)) {
    fullDir = path.join(os.homedir(), 'Desktop', fullDir.replace(/^Desktop[\\/]?/i, ''));
  } else if (!path.isAbsolute(fullDir)) {
    fullDir = path.join(os.homedir(), fullDir);
  }
  return path.resolve(fullDir);
}

/** A plain file name with an allowed extension — no folders, no "..". */
export function validateExportFileName(filename: string): string | null {
  const name = String(filename || '');
  if (!name || name !== path.basename(name) || name.includes('..') || /[\\/:*?"<>|]/.test(name)) {
    return 'Invalid file name.';
  }
  if (!EXPORT_EXTENSIONS.has(path.extname(name).toLowerCase())) {
    return `Files of type "${path.extname(name) || '(none)'}" cannot be saved here.`;
  }
  return null;
}

/**
 * Make sure the app may write into `dir`. Folders outside the approved list
 * are allowed only after the user confirms in a native dialog (remembered).
 */
export async function ensureFolderAllowed(dir: string, win: BrowserWindow | null): Promise<string | null> {
  if (isApprovedFolder(dir)) return null;
  const options = {
    type: 'question' as const,
    buttons: ['Allow', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Save report files',
    message: 'Allow DIAMO ERP to save report files in this folder?',
    detail: dir,
  };
  const result = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  if (result.response !== 0) {
    return `Saving into "${dir}" was not allowed. Choose a folder in Documents\\DIAMO_Auto_Exports or approve the folder when asked.`;
  }
  approveExportFolder(dir);
  return null;
}

/** May the renderer open this file with the default program? */
export function canOpenExportedFile(filePath: string): boolean {
  if (!filePath || !path.isAbsolute(filePath)) return false;
  if (!EXPORT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return false;
  return isApprovedFolder(path.dirname(filePath));
}
