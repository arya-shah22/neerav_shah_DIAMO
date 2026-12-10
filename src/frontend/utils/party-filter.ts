/** ACC-05: groups whose ledgers are never a buyer, seller or job-work party. */
const NON_PARTY_GROUPS = new Set([
  'bank accounts', 'cash accounts', 'cash-in-hand', 'cash in hand', 'duties & taxes',
  'sales accounts', 'purchase accounts', 'direct expenses', 'indirect expenses',
  'direct income', 'indirect income', 'stock-in-trade', 'provisions', 'bank od a/c', 'bank od accounts',
]);

interface PartyLike {
  isBroker?: boolean | null;
  accountGroup?: { groupName?: string | null } | null;
}

/** True when the ledger can be picked as the party of an invoice or challan. */
export const isInvoiceParty = (a: PartyLike): boolean =>
  !a.isBroker && !NON_PARTY_GROUPS.has(String(a.accountGroup?.groupName ?? '').trim().toLowerCase());
