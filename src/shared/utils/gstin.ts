// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — GSTIN helpers (format, check character, PAN match)
// ═══════════════════════════════════════════════════════════════

const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

/** Compute the 15th (check) character of a GSTIN from its first 14 characters. */
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const value = GSTIN_CHARS.indexOf(first14[i]);
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
}

/**
 * Returns an error message when the GSTIN is not valid, or null when it is fine.
 * `pan` (optional) must equal characters 3-12 of the GSTIN.
 */
export function validateGstin(gstin: string, pan?: string | null): string | null {
  const g = gstin.trim().toUpperCase();
  if (!GSTIN_PATTERN.test(g)) return 'Invalid Indian GSTIN format (e.g. 24ABCDE1234F1Z5)';
  if (gstinCheckChar(g.slice(0, 14)) !== g[14]) return 'Invalid GSTIN: the check character does not match. Please re-check the number.';
  if (pan && pan.trim() && g.slice(2, 12) !== pan.trim().toUpperCase()) {
    return `GSTIN does not match the PAN (characters 3-12 of the GSTIN must be ${pan.trim().toUpperCase()}).`;
  }
  return null;
}
