// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Challan Types (Stage 6)
// ═══════════════════════════════════════════════════════════════

export type ChallanPurpose =
  | 'TRADING_JHANGHAD'
  | 'JOB_WORK'
  | 'INTERNAL_TRANSFER'
  | 'CERTIFICATION'
  | 'SALE_ORDER'
  | 'PURCHASE_ORDER';

// Must match the Prisma `ChallanStatus` enum exactly — any other value is
// rejected by the database ("Invalid value for argument status").
export type ChallanStatus =
  | 'DRAFT'
  | 'ISSUED'
  | 'DISPATCHED'
  | 'PENDING'
  | 'PARTIAL_RETURN'
  | 'RETURNED'
  | 'CONVERTED'
  | 'CLOSED'
  | 'CANCELLED'
  | 'OVERDUE';

export interface IChallanItem {
  id?: number;
  challanVoucherId?: number;
  rowNumber: number;
  qualityId: number;
  carats: number;
  pieces: number;
  rate: number;
  amount: number;
  returnedCarats?: number;
  returnedPieces?: number;
  stockPacketId?: number | null;
  stockPacketIdNumber?: string | null;
  remarks?: string | null;
  quality?: {
    id: number;
    qualityName: string;
    hsnNumber?: string | null;
  };
}

export interface IChallan {
  id: number;
  companyId: number;
  financialYearId: number;
  purpose: ChallanPurpose;
  voucherNumber: string;
  challanNumber: string;
  challanDate: string;
  status: ChallanStatus;
  partyId: number;
  partyName?: string | null;
  expectedReturnDate?: string | null;
  actualReturnDate?: string | null;
  totalCarats: number;
  totalPieces: number;
  totalAmount: number;
  returnedCarats: number;
  returnedPieces: number;
  transactionCurrency?: 'INR' | 'USD';
  exchangeRate?: number;
  totalAmountAlt?: number;
  narration?: string | null;
  party?: {
    id: number;
    accountName: string;
    mobile?: string | null;
    city?: string | null;
    gstinNumber?: string | null;
    stateCode?: string | null;
    addressLine1?: string | null;
    addressLine2?: string | null;
  };
  items: IChallanItem[];
}

export const CHALLAN_PURPOSE_LABELS: Record<ChallanPurpose, string> = {
  TRADING_JHANGHAD: 'Jhanghad (Trading)',
  JOB_WORK: 'Job Work Issue',
  SALE_ORDER: 'Sales Order',
  PURCHASE_ORDER: 'Purchase Order',
  INTERNAL_TRANSFER: 'Internal Transfer',
  CERTIFICATION: 'Certification Issue',
};

export const CHALLAN_STATUS_LABELS: Record<ChallanStatus, string> = {
  DRAFT: 'Draft',
  ISSUED: 'Issued',
  DISPATCHED: 'Dispatched',
  PENDING: 'Pending',
  PARTIAL_RETURN: 'Partially Returned',
  RETURNED: 'Returned',
  CONVERTED: 'Converted',
  CLOSED: 'Closed',
  CANCELLED: 'Cancelled',
  OVERDUE: 'Overdue',
};

/** Order-specific wording (orders are not issued on approval, so nothing is "returned"). */
const ORDER_STATUS_LABELS: Partial<Record<ChallanStatus, string>> = {
  ISSUED: 'Open',
  DISPATCHED: 'Dispatched',
  CONVERTED: 'Invoiced',
  CLOSED: 'Closed',
  CANCELLED: 'Cancelled',
};

export const isOrderPurpose = (purpose: ChallanPurpose): boolean =>
  purpose === 'SALE_ORDER' || purpose === 'PURCHASE_ORDER';

/** Statuses a user may move a voucher to, per purpose. */
export const CHALLAN_STATUS_OPTIONS_BY_PURPOSE: Record<ChallanPurpose, ChallanStatus[]> = {
  TRADING_JHANGHAD: ['ISSUED', 'PARTIAL_RETURN', 'RETURNED', 'CONVERTED', 'CLOSED', 'CANCELLED'],
  JOB_WORK: ['ISSUED', 'PARTIAL_RETURN', 'RETURNED', 'CONVERTED', 'CLOSED', 'CANCELLED'],
  SALE_ORDER: ['ISSUED', 'DISPATCHED', 'CONVERTED', 'CLOSED', 'CANCELLED'],
  PURCHASE_ORDER: ['ISSUED', 'CONVERTED', 'CLOSED', 'CANCELLED'],
  INTERNAL_TRANSFER: ['ISSUED', 'RETURNED', 'CLOSED', 'CANCELLED'],
  CERTIFICATION: ['ISSUED', 'PARTIAL_RETURN', 'RETURNED', 'CLOSED', 'CANCELLED'],
};

export const getChallanStatusLabel = (status: string, purpose: ChallanPurpose): string => {
  const s = status as ChallanStatus;
  if (isOrderPurpose(purpose) && ORDER_STATUS_LABELS[s]) return ORDER_STATUS_LABELS[s]!;
  if (purpose === 'TRADING_JHANGHAD' && s === 'CONVERTED') return 'Converted to Invoice';
  return CHALLAN_STATUS_LABELS[s] || status;
};

/** Options for a status picker; keeps the current status selectable even if not in the purpose list. */
export const getChallanStatusOptions = (purpose: ChallanPurpose, current?: string) => {
  const list = [...CHALLAN_STATUS_OPTIONS_BY_PURPOSE[purpose]];
  if (current && !list.includes(current as ChallanStatus) && CHALLAN_STATUS_LABELS[current as ChallanStatus]) {
    list.unshift(current as ChallanStatus);
  }
  return list.map((value) => ({ value, label: getChallanStatusLabel(value, purpose) }));
};

/** Purpose-specific UI wording (CH-05). */
export const getChallanTerms = (purpose: ChallanPurpose) => {
  const isOrder = isOrderPurpose(purpose);
  return {
    docName: isOrder ? 'Order' : purpose === 'JOB_WORK' ? 'Job Work Challan' : 'Memo',
    dateLabel: isOrder ? 'Order Date *' : 'Challan Date *',
    expectedDateLabel: isOrder
      ? (purpose === 'SALE_ORDER' ? 'Expected Delivery Date' : 'Expected Receipt Date')
      : 'Expected Return Date',
    printExpectedDateLabel: isOrder
      ? (purpose === 'SALE_ORDER' ? 'DELIVERY BY' : 'EXPECTED BY')
      : 'RETURN BY',
  };
};

export const CHALLAN_STATUS_BADGE_VARIANT: Record<
  ChallanStatus,
  'default' | 'success' | 'warning' | 'danger' | 'info' | 'primary'
> = {
  DRAFT: 'default',
  ISSUED: 'primary',
  DISPATCHED: 'info',
  PENDING: 'warning',
  PARTIAL_RETURN: 'warning',
  RETURNED: 'success',
  CONVERTED: 'info',
  CLOSED: 'default',
  CANCELLED: 'danger',
  OVERDUE: 'danger',
};
