// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Challan / Order print helpers
// Memos (Jhanghad) and job-work challans are delivery challans, not sales:
// they must not print sale-invoice terms, bank details or a "goods once sold"
// clause (CH-03 / PRN-11). Orders get order wording.
// ═══════════════════════════════════════════════════════════════

import {
  DEFAULT_LAYOUT_CONFIG,
  IPrintLayoutConfig,
  mergeWithDefaults,
} from '../../../shared/types/print-template.types';
import { ChallanPurpose } from './challan.types';

export const challanPurposeToVoucherType = (purpose: ChallanPurpose): string => {
  switch (purpose) {
    case 'JOB_WORK':
      return 'MEMO_JOB_WORK';
    case 'SALE_ORDER':
      return 'MEMO_SALE_ORDER';
    case 'PURCHASE_ORDER':
      return 'MEMO_PURCHASE_ORDER';
    default:
      return 'MEMO_TRADING';
  }
};

const PRINT_TITLES: Record<ChallanPurpose, string> = {
  TRADING_JHANGHAD: 'APPROVAL MEMO (JHANGHAD)',
  JOB_WORK: 'JOB WORK DELIVERY CHALLAN',
  SALE_ORDER: 'SALES ORDER',
  PURCHASE_ORDER: 'PURCHASE ORDER',
  INTERNAL_TRANSFER: 'INTERNAL TRANSFER CHALLAN',
  CERTIFICATION: 'CERTIFICATION DELIVERY CHALLAN',
};

const getWording = (purpose: ChallanPurpose, companyName: string) => {
  const owner = companyName || 'the sender';
  switch (purpose) {
    case 'JOB_WORK':
      return {
        terms:
          '1. Goods are sent for job work only. This is not a sale.\n' +
          `2. The goods remain the property of ${owner} and must be returned after processing, with the received weight and process loss stated.\n` +
          '3. The job worker holds the goods at their own risk until they are returned.',
        declaration: 'This is a delivery challan for goods sent for job work. It is not a tax invoice.',
      };
    case 'SALE_ORDER':
      return {
        terms:
          '1. This is an order confirmation, not a tax invoice.\n' +
          '2. Goods will be invoiced at the rates shown when they are dispatched.',
        declaration: 'This sales order is not a tax invoice.',
      };
    case 'PURCHASE_ORDER':
      return {
        terms:
          '1. Please supply the goods listed above at the rates shown.\n' +
          '2. Please quote this order number on your invoice.',
        declaration: 'This purchase order is not a tax invoice.',
      };
    case 'TRADING_JHANGHAD':
    default:
      return {
        terms:
          '1. Goods are sent on approval (Jhanghad) only. This is not a sale.\n' +
          `2. The goods remain the property of ${owner} and are held at the recipient's risk until they are returned or invoiced.\n` +
          '3. Goods not returned by the return date will be invoiced at the rates shown.',
        declaration: 'This is a delivery challan for goods sent on approval. It is not a tax invoice.',
      };
  }
};

/**
 * Builds the layout config for a challan / order print. The saved template is
 * respected; only the stock sale-invoice wording (left at its default) is
 * replaced, and bank / payment-QR blocks are dropped for memos and job-work
 * challans because nothing is payable on them.
 */
export const buildChallanPrintConfig = (
  raw: Partial<IPrintLayoutConfig> | null | undefined,
  purpose: ChallanPurpose,
  companyName: string,
): IPrintLayoutConfig => {
  const cfg = mergeWithDefaults(raw || null, challanPurposeToVoucherType(purpose));
  const wording = getWording(purpose, companyName);
  const termsIsStock = !cfg.footer.customTermsText || cfg.footer.customTermsText === DEFAULT_LAYOUT_CONFIG.footer.customTermsText;
  const declIsStock = !cfg.footer.declarationText || cfg.footer.declarationText === DEFAULT_LAYOUT_CONFIG.footer.declarationText;
  const isIssueChallan = purpose === 'TRADING_JHANGHAD' || purpose === 'JOB_WORK';

  return {
    ...cfg,
    footer: {
      ...cfg.footer,
      customTermsText: termsIsStock ? wording.terms : cfg.footer.customTermsText,
      declarationText: declIsStock ? wording.declaration : cfg.footer.declarationText,
      showBankDetails: isIssueChallan ? false : cfg.footer.showBankDetails,
      showPaymentQr: isIssueChallan ? false : cfg.footer.showPaymentQr,
    },
  };
};

export interface ChallanPrintSource {
  voucherNumber: string;
  challanDate: string;
  expectedReturnDate?: string | null;
  transactionCurrency?: 'INR' | 'USD';
  exchangeRate?: number | string | null;
  totalAmount: number;
  party?: {
    accountName: string;
    city?: string | null;
    mobile?: string | null;
    gstinNumber?: string | null;
    stateCode?: string | null;
    addressLine1?: string | null;
    addressLine2?: string | null;
  } | null;
  items: Array<{
    qualityName: string;
    hsnCode?: string | null;
    packetNo?: string | null;
    carats: number;
    pieces: number;
    rate: number;
    amount: number;
    remarks?: string | null;
  }>;
  narration?: string | null;
}

/** Print data for PrintTemplate. No made-up figures: a USD voucher uses its own rate. */
export const buildChallanPrintData = (src: ChallanPrintSource, purpose: ChallanPurpose) => {
  const currency = src.transactionCurrency || 'INR';
  const rate = Number(src.exchangeRate) || 0;
  const total = Math.round((Number(src.totalAmount) || 0) * 100) / 100;

  return {
    voucherNumber: src.voucherNumber,
    voucherDate: src.challanDate,
    expectedReturnDate: src.expectedReturnDate || null,
    invoiceType: PRINT_TITLES[purpose],
    transactionCurrency: currency,
    ...(currency === 'USD' && rate > 0
      ? { exchangeRate: rate, totalAmountAlt: Math.round(total * rate * 100) / 100 }
      : {}),
    party: src.party
      ? {
          accountName: src.party.accountName,
          city: src.party.city || null,
          mobile: src.party.mobile || null,
          gstinNumber: src.party.gstinNumber || null,
          stateCode: src.party.stateCode || null,
          addressLine1: src.party.addressLine1 || null,
          addressLine2: src.party.addressLine2 || null,
        }
      : null,
    items: src.items.map((item, idx) => ({
      srNo: idx + 1,
      hsnCode: item.hsnCode || null,
      packetNo: item.packetNo || null,
      qualityName: item.qualityName,
      carats: Number(item.carats) || 0,
      pieces: Number(item.pieces) || 0,
      rate: Number(item.rate) || 0,
      amount: Math.round((Number(item.amount) || 0) * 100) / 100,
      remarks: item.remarks || '',
    })),
    netAmount: total,
  };
};
