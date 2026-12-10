// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Report export schedules (Report Intelligence)
// Schedules and archives are stored per company. Only schedules the user
// created run, and a new schedule's first automatic run is the next period
// (use "Trigger Now" for an immediate export).
// ═══════════════════════════════════════════════════════════════

import { useEffect, useRef } from 'react';
import { useActiveCompany } from './useActiveCompany';
import * as XLSX from 'xlsx';
import {
  getBalanceSheetPDFHtml,
  getProfitLossPDFHtml,
  getTrialBalancePDFHtml,
  getCashFlowPDFHtml,
  getFundFlowPDFHtml,
  getStockReportPDFHtml,
  getDayBookPDFHtml,
  getOutstandingPDFHtml
} from '../utils/reportExports';

/** Reports that can actually be exported by a schedule. */
export const SCHEDULABLE_REPORT_PATHS = [
  '/reports/balance-sheet',
  '/reports/profit-loss',
  '/reports/trial-balance',
  '/reports/cash-flow',
  '/reports/fund-flow',
  '/reports/stock',
  '/reports/day-book',
  '/reports/outstanding',
];

export const SCHEDULE_FORMATS = ['PDF', 'CSV', 'XLSX'];

export const reportSchedulesKey = (companyId: number) => `diamo_report_schedules_c${companyId}`;
export const reportArchivesKey = (companyId: number) => `diamo_report_archives_c${companyId}`;

/** Local calendar date as YYYY-MM-DD (not the UTC date). */
export const localDateStr = (d: Date = new Date()): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export const readStoredList = (key: string): any[] => {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

export const generateCSVContent = (reportPath: string, d: any): string => {
  if (reportPath === '/reports/balance-sheet') {
    const rows: any[][] = [
      ['LIABILITIES & CAPITAL', '', 'ASSETS', ''],
      ['Group Name', 'Amount', 'Group Name', 'Amount'],
    ];
    const maxLength = Math.max((d.capital?.length || 0) + (d.liabilities?.length || 0), d.assets?.length || 0);
    const liabList = [...(d.capital || []).map((c: any) => ({ name: c.groupName, amount: c.amount })), ...(d.liabilities || []).map((l: any) => ({ name: l.groupName, amount: l.amount }))];
    for (let i = 0; i < maxLength; i++) {
      const liab = liabList[i] || { name: '', amount: '' };
      const asset = (d.assets || [])[i] || { name: '', amount: '' };
      rows.push([liab.name ? `"${liab.name}"` : '', liab.amount, asset.name ? `"${asset.name}"` : '', asset.amount]);
    }
    rows.push([]);
    rows.push(['"Total Liabilities & Capital"', (d.totalLiabilities || 0) + (d.totalCapital || 0), '"Total Assets"', d.totalAssets || 0]);
    if (d.profitLossDetails) {
      const pl = d.profitLossDetails;
      rows.push([]);
      rows.push(['TRADING & PROFIT & LOSS SUMMARY']);
      rows.push(['Opening Stock', 0, 'Sales', pl.revenue?.sales || 0]);
      rows.push(['Purchases', pl.costOfGoods?.purchases || 0, 'Direct Income', pl.revenue?.jobWorkIncome || 0]);
      rows.push(['Direct Expenses', (pl.costOfGoods?.jobWorkExpense || 0) + (pl.costOfGoods?.directExpense || 0), 'Indirect Income', pl.otherIncome || 0]);
      rows.push(['Indirect Expenses', pl.expenses?.operatingExpense || 0, 'Closing Stock', 0]);
      rows.push([pl.netProfit < 0 ? 'NET LOSS' : '', pl.netProfit < 0 ? Math.abs(pl.netProfit) : '', pl.netProfit >= 0 ? 'NET PROFIT' : '', pl.netProfit >= 0 ? pl.netProfit : '']);
    }
    return rows.map(e => e.join(',')).join('\n');
  }

  if (reportPath === '/reports/profit-loss') {
    const rows = [
      ['SECTION', 'PARTICULARS', 'AMOUNT'],
      ['1. REVENUE', 'Sales Income', d.revenue?.sales || 0],
      ['', 'Job Work Income', d.revenue?.jobWorkIncome || 0],
      ['', 'Total Revenue (A)', d.revenue?.total || 0],
      [],
      ['2. COST OF SALES', 'Purchases', d.costOfGoods?.purchases || 0],
      ['', 'Job Work Expenses', d.costOfGoods?.jobWorkExpense || 0],
      ['', 'Direct Expenses', d.costOfGoods?.directExpense || 0],
      ['', 'Total Cost of Sales (B)', d.costOfGoods?.total || 0],
      [],
      ['GROSS PROFIT', 'Gross Profit (A - B)', d.grossProfit || 0],
      [],
      ['3. OPERATING EXPENSES', 'Indirect & Operating Expenses', d.expenses?.operatingExpense || 0],
      ['', 'Total Operating Expenses (C)', d.expenses?.total || 0],
      [],
      ['4. OTHER INCOME', 'Interest & Other Incomes (D)', d.otherIncome || 0],
      [],
      ['NET PROFIT', 'Net Profit For The Period', d.netProfit || 0],
    ];
    return rows.map(e => e.map(val => typeof val === 'string' ? `"${val}"` : val).join(',')).join('\n');
  }

  if (reportPath === '/reports/trial-balance') {
    const rows = [
      ['ACCOUNT', 'GROUP', 'DEBIT (DR)', 'CREDIT (CR)'],
      ...(d.groups || []).map((g: any) => [`"${g.accountName || ''}"`, `"${g.groupName || ''}"`, g.debit || 0, g.credit || 0]),
      ['Total Balance', '', d.totalDebit || 0, d.totalCredit || 0],
      ['Variance', '', d.variance || 0, '']
    ];
    return rows.map(e => e.join(',')).join('\n');
  }

  if (reportPath === '/reports/cash-flow') {
    const rows = [
      ['SECTION', 'PARTICULARS', 'AMOUNT'],
      ['Opening Cash Balance', '', d.openingCash || 0],
      [],
      ['1. OPERATING ACTIVITIES', 'Operating Inflows', d.operating?.inflow || 0],
      ['', 'Operating Outflows', -(d.operating?.outflow || 0)],
      ['', 'Net Operating Cash (A)', d.operating?.net || 0],
      [],
      ['2. INVESTING ACTIVITIES', 'Investing Inflows', d.investing?.inflow || 0],
      ['', 'Investing Outflows', -(d.investing?.outflow || 0)],
      ['', 'Net Investing Cash (B)', d.investing?.net || 0],
      [],
      ['3. FINANCING ACTIVITIES', 'Financing Inflows', d.financing?.inflow || 0],
      ['', 'Financing Outflows', -(d.financing?.outflow || 0)],
      ['', 'Net Financing Cash (C)', d.financing?.net || 0],
      [],
      ['NET CASH MOVEMENT', 'Net Change in Cash (A + B + C)', d.netChange || 0],
      ['Cash at End of Period', '', d.closingCash || 0]
    ];
    return rows.map(e => e.map((val: any) => typeof val === 'string' ? `"${val}"` : val).join(',')).join('\n');
  }

  if (reportPath === '/reports/fund-flow') {
    const rows: any[][] = [
      ['SECTION', 'PARTICULARS', 'OPENING', 'CLOSING', 'NET CHANGE'],
      ['1. WORKING CAPITAL'],
      ['Current Assets', '', d.workingCapital?.openingCurrentAssets || 0, d.workingCapital?.closingCurrentAssets || 0, (d.workingCapital?.closingCurrentAssets || 0) - (d.workingCapital?.openingCurrentAssets || 0)],
      ['Current Liabilities', '', d.workingCapital?.openingCurrentLiabilities || 0, d.workingCapital?.closingCurrentLiabilities || 0, (d.workingCapital?.closingCurrentLiabilities || 0) - (d.workingCapital?.openingCurrentLiabilities || 0)],
      ['Working Capital', '', d.workingCapital?.openingWorkingCapital || 0, d.workingCapital?.closingWorkingCapital || 0, d.workingCapital?.change || 0],
      [],
      ['2. SOURCES OF FUNDS'],
      ...(d.sources || []).map((s: any) => [s.description, '', '', '', s.amount]),
      ['Total Sources', '', '', '', d.sourcesTotal || 0],
      [],
      ['3. APPLICATION OF FUNDS'],
      ...(d.applications || []).map((a: any) => [a.description, '', '', '', a.amount]),
      ['Total Applications', '', '', '', d.applicationsTotal || 0],
    ];
    return rows.map(e => e.map((val: any) => typeof val === 'string' ? `"${val}"` : val).join(',')).join('\n');
  }

  if (reportPath === '/reports/stock') {
    const rows: any[][] = [];
    rows.push(['STOCK REPORT SUMMARY']);
    rows.push(['Total Packets', d.summary?.totalPackets || 0, `${(d.summary?.totalCarats || 0).toFixed(3)} Cts`]);
    rows.push(['Total Valuation', `₹${(d.summary?.totalValuation || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`]);
    rows.push([]);
    rows.push(['PACKET NUMBER', 'QUALITY', 'SHAPE', 'COLOR', 'CLARITY', 'CARATS', 'RATE', 'VALUE', 'STATUS', 'LOCATION']);
    (d.packets || []).forEach((p: any) => {
      rows.push([
        `"${p.stockIdNumber || p.packetNumber || ''}"`,
        `"${p.qualityName || '—'}"`,
        `"${p.shape || '—'}"`,
        `"${p.color || '—'}"`,
        `"${p.clarity || '—'}"`,
        p.caratWeight || p.carats || 0,
        p.costRate || 0,
        p.totalValue || p.valuation || 0,
        `"${p.currentStatus || p.status || '—'}"`,
        `"${p.location || '—'}"`
      ]);
    });
    return rows.map(e => e.join(',')).join('\n');
  }

  if (reportPath === '/reports/day-book') {
    const headers = ['VOUCHER NO', 'TYPE', 'PARTICULARS', 'DEBIT (DR)', 'CREDIT (CR)', 'NARRATION'];
    const rows = (d.transactions || []).map((t: any) => [
      `"${t.voucherNumber || ''}"`,
      `"${t.voucherType || ''}"`,
      `"${t.accountName || ''}"`,
      t.debitCreditType === 'DEBIT' ? t.amount : 0,
      t.debitCreditType === 'CREDIT' ? t.amount : 0,
      `"${t.narration || ''}"`
    ]);
    return [headers.join(','), ...rows.map((e: any) => e.join(','))].join('\n');
  }

  if (reportPath === '/reports/outstanding') {
    const entries = Array.isArray(d) ? d : [];
    const headers = ['ACCOUNT NAME', 'TOTAL OUTSTANDING', '0-30 DAYS', '31-60 DAYS', '61-90 DAYS', '91-180 DAYS', '181-365 DAYS', '>365 DAYS'];
    const rows = entries.map((e: any) => [
      `"${e.accountName || ''}"`,
      e.totalOutstanding || 0,
      e.aging?.bucket_0_30 || 0,
      e.aging?.bucket_31_60 || 0,
      e.aging?.bucket_61_90 || 0,
      e.aging?.bucket_91_180 || 0,
      e.aging?.bucket_181_365 || 0,
      e.aging?.bucket_above_365 || 0
    ]);
    return [headers.join(','), ...rows.map((e: any) => e.join(','))].join('\n');
  }

  return '';
};

// XLSX GENERATORS
export const generateXLSXBase64 = (reportPath: string, d: any, activeCompany: any): string => {
  let rows: any[][] = [];
  let sheetName = 'Statement';

  if (reportPath === '/reports/balance-sheet') {
    sheetName = 'Balance Sheet';
    rows = [
      ['DIAMO ERP — BALANCE SHEET'],
      ['Company:', activeCompany?.companyName || ''],
      ['Date Generated:', new Date().toLocaleString('en-IN')],
      [],
      ['LIABILITIES & CAPITAL', '', 'ASSETS', ''],
      ['Group Name', 'Amount', 'Group Name', 'Amount'],
    ];
    const liabList = [...(d.capital || []).map((c: any) => ({ name: c.groupName, amount: c.amount })), ...(d.liabilities || []).map((l: any) => ({ name: l.groupName, amount: l.amount }))];
    const maxLen = Math.max(liabList.length, (d.assets || []).length);
    for (let i = 0; i < maxLen; i++) {
      const liab = liabList[i] || { name: '', amount: '' };
      const asset = (d.assets || [])[i] || { name: '', amount: '' };
      rows.push([liab.name, liab.amount, asset.name, asset.amount]);
    }
    rows.push([]);
    rows.push(['Total Liabilities & Capital', (d.totalLiabilities || 0) + (d.totalCapital || 0), 'Total Assets', d.totalAssets || 0]);

  } else if (reportPath === '/reports/profit-loss') {
    sheetName = 'Profit & Loss';
    rows = [
      ['DIAMO ERP — PROFIT & LOSS STATEMENT'],
      ['Company:', activeCompany?.companyName || ''],
      ['Date Generated:', new Date().toLocaleString('en-IN')],
      [],
      ['SECTION', 'PARTICULARS', 'AMOUNT'],
      ['1. REVENUE', 'Sales Income', d.revenue?.sales || 0],
      ['', 'Job Work Income', d.revenue?.jobWorkIncome || 0],
      ['', 'Total Revenue (A)', d.revenue?.total || 0],
      [],
      ['2. COST OF SALES', 'Purchases', d.costOfGoods?.purchases || 0],
      ['', 'Job Work Expenses', d.costOfGoods?.jobWorkExpense || 0],
      ['', 'Direct Expenses', d.costOfGoods?.directExpense || 0],
      ['', 'Total Cost of Sales (B)', d.costOfGoods?.total || 0],
      [],
      ['GROSS PROFIT', 'Gross Profit (A - B)', d.grossProfit || 0],
      [],
      ['3. OPERATING EXPENSES', 'Indirect & Operating Expenses', d.expenses?.operatingExpense || 0],
      ['', 'Total Operating Expenses (C)', d.expenses?.total || 0],
      [],
      ['4. OTHER INCOME', 'Interest & Other Incomes (D)', d.otherIncome || 0],
      [],
      ['NET PROFIT', 'Net Profit For The Period', d.netProfit || 0],
    ];

  } else if (reportPath === '/reports/trial-balance') {
    sheetName = 'Trial Balance';
    rows = [
      ['DIAMO ERP — TRIAL BALANCE'],
      ['Company:', activeCompany?.companyName || ''],
      ['Date Generated:', new Date().toLocaleString('en-IN')],
      [],
      ['ACCOUNT', 'GROUP', 'DEBIT (Dr)', 'CREDIT (Cr)'],
    ];
    (d.groups || []).forEach((g: any) => { rows.push([g.accountName || '', g.groupName || '', g.debit, g.credit]); });
    rows.push(['Total Balance', '', d.totalDebit || 0, d.totalCredit || 0]);
    rows.push(['Variance', '', d.variance || 0, '']);

  } else if (reportPath === '/reports/cash-flow') {
    sheetName = 'Cash Flow';
    rows = [
      ['DIAMO ERP — CASH FLOW STATEMENT'],
      ['Company:', activeCompany?.companyName || ''],
      ['Date Generated:', new Date().toLocaleString('en-IN')],
      [],
      ['SECTION', 'PARTICULARS', 'AMOUNT'],
      ['Opening Balance', '', d.openingCash || 0],
      [],
      ['1. OPERATING', 'Inflows', d.operating?.inflow || 0],
      ['', 'Outflows', -(d.operating?.outflow || 0)],
      ['', 'Net Operating Cash (A)', d.operating?.net || 0],
      [],
      ['2. INVESTING', 'Inflows', d.investing?.inflow || 0],
      ['', 'Outflows', -(d.investing?.outflow || 0)],
      ['', 'Net Investing Cash (B)', d.investing?.net || 0],
      [],
      ['3. FINANCING', 'Inflows', d.financing?.inflow || 0],
      ['', 'Outflows', -(d.financing?.outflow || 0)],
      ['', 'Net Financing Cash (C)', d.financing?.net || 0],
      [],
      ['NET CASH MOVEMENT', 'Net Change (A+B+C)', d.netChange || 0],
      ['CLOSING BALANCE', '', d.closingCash || 0],
    ];

  } else if (reportPath === '/reports/fund-flow') {
    sheetName = 'Fund Flow';
    rows = [
      ['DIAMO ERP — FUND FLOW STATEMENT'],
      ['Company:', activeCompany?.companyName || ''],
      ['Date Generated:', new Date().toLocaleString('en-IN')],
      [],
      ['SECTION', 'PARTICULARS', 'OPENING', 'CLOSING', 'NET CHANGE'],
      ['Working Capital'],
      ['', 'Current Assets', d.workingCapital?.openingCurrentAssets || 0, d.workingCapital?.closingCurrentAssets || 0, (d.workingCapital?.closingCurrentAssets || 0) - (d.workingCapital?.openingCurrentAssets || 0)],
      ['', 'Current Liabilities', d.workingCapital?.openingCurrentLiabilities || 0, d.workingCapital?.closingCurrentLiabilities || 0, (d.workingCapital?.closingCurrentLiabilities || 0) - (d.workingCapital?.openingCurrentLiabilities || 0)],
      ['', 'Net Working Capital', d.workingCapital?.openingWorkingCapital || 0, d.workingCapital?.closingWorkingCapital || 0, d.workingCapital?.change || 0],
      [],
      ['Sources of Funds'],
      ...(d.sources || []).map((s: any) => ['', s.description, '', '', s.amount]),
      ['', 'Total Sources', '', '', d.sourcesTotal || 0],
      [],
      ['Application of Funds'],
      ...(d.applications || []).map((a: any) => ['', a.description, '', '', a.amount]),
      ['', 'Total Applications', '', '', d.applicationsTotal || 0],
    ];

  } else if (reportPath === '/reports/stock') {
    sheetName = 'Stock Report';
    rows = [
      ['DIAMO ERP — STOCK REPORT'],
      ['Company:', activeCompany?.companyName || ''],
      ['Date Generated:', new Date().toLocaleString('en-IN')],
      ['Total Packets:', d.summary?.totalPackets || 0],
      ['Total Carats:', (d.summary?.totalCarats || 0).toFixed(3)],
      ['Total Valuation:', d.summary?.totalValuation || 0],
      [],
      ['PACKET NUMBER', 'QUALITY', 'SHAPE', 'COLOR', 'CLARITY', 'CARATS', 'RATE', 'VALUE', 'STATUS', 'LOCATION'],
    ];
    (d.packets || []).forEach((p: any) => {
      rows.push([p.stockIdNumber || p.packetNumber || '', p.qualityName || '—', p.shape || '—', p.color || '—', p.clarity || '—', p.caratWeight || p.carats || 0, p.costRate || 0, p.totalValue || p.valuation || 0, p.currentStatus || p.status || '—', p.location || '—']);
    });

  } else if (reportPath === '/reports/day-book') {
    sheetName = 'Day Book';
    rows = [
      ['DIAMO ERP — DAY BOOK'],
      ['Company:', activeCompany?.companyName || ''],
      ['Date Generated:', new Date().toLocaleString('en-IN')],
      [],
      ['VOUCHER NO', 'TYPE', 'PARTICULARS', 'DEBIT (DR)', 'CREDIT (CR)', 'NARRATION'],
    ];
    (d.transactions || []).forEach((t: any) => {
      rows.push([t.voucherNumber || '', t.voucherType || '', t.accountName || '', t.debitCreditType === 'DEBIT' ? t.amount : 0, t.debitCreditType === 'CREDIT' ? t.amount : 0, t.narration || '']);
    });

  } else if (reportPath === '/reports/outstanding') {
    sheetName = 'Outstanding';
    rows = [
      ['DIAMO ERP — OUTSTANDING STATEMENTS'],
      ['Company:', activeCompany?.companyName || ''],
      ['Date Generated:', new Date().toLocaleString('en-IN')],
      [],
      ['ACCOUNT NAME', 'TOTAL OUTSTANDING', '0-30 DAYS', '31-60 DAYS', '61-90 DAYS', '91-180 DAYS', '181-365 DAYS', '>365 DAYS'],
    ];
    const entries = Array.isArray(d) ? d : [];
    entries.forEach((e: any) => {
      rows.push([e.accountName || '', e.totalOutstanding || 0, e.aging?.bucket_0_30 || 0, e.aging?.bucket_31_60 || 0, e.aging?.bucket_61_90 || 0, e.aging?.bucket_91_180 || 0, e.aging?.bucket_181_365 || 0, e.aging?.bucket_above_365 || 0]);
    });
  }

  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });
};

// HTML GENERATOR
export const generateReportHTML = (reportPath: string, d: any, activeCompany: any): string => {
  if (!activeCompany) return '';
  const dateNow = new Date().toLocaleDateString('en-IN');
  const filterDate = dateNow.split('/').reverse().join('-');
  const startDate = '';
  const endDate = dateNow.split('/').reverse().join('-');

  if (reportPath === '/reports/balance-sheet') {
    return getBalanceSheetPDFHtml(d, activeCompany, filterDate);
  }
  if (reportPath === '/reports/profit-loss') {
    return getProfitLossPDFHtml(d, activeCompany, startDate, endDate);
  }
  if (reportPath === '/reports/trial-balance') {
    return getTrialBalancePDFHtml(d, activeCompany, filterDate);
  }
  if (reportPath === '/reports/cash-flow') {
    return getCashFlowPDFHtml(d, activeCompany, startDate, endDate);
  }
  if (reportPath === '/reports/fund-flow') {
    return getFundFlowPDFHtml(d, activeCompany, startDate, endDate);
  }
  if (reportPath === '/reports/stock') {
    return getStockReportPDFHtml(d, activeCompany, 'REGISTER');
  }
  if (reportPath === '/reports/day-book') {
    return getDayBookPDFHtml(d, activeCompany, dateNow, null);
  }
  if (reportPath === '/reports/outstanding') {
    return getOutstandingPDFHtml(d, activeCompany, 'RECEIVABLE');
  }

  return `<html><body><h1>Report not supported</h1></body></html>`;
};

/**
 * Fetch, render and save one scheduled report, then record it in the
 * company's archive list. Returns success only when the file was written.
 */
export const runReportExport = async (
  s: any,
  activeCompany: any,
  companyId: number,
  trigger: 'Manual Force Run' | 'Auto Schedule',
): Promise<{ success: boolean; filePath?: string; error?: string }> => {
  const reportPath: string = s.reportPath;
  const format = String(s.format || '').toUpperCase();
  if (!SCHEDULABLE_REPORT_PATHS.includes(reportPath)) {
    return { success: false, error: `"${s.name}" cannot be exported automatically.` };
  }
  if (!SCHEDULE_FORMATS.includes(format)) {
    return { success: false, error: `Format "${s.format}" is not supported.` };
  }

  const today = localDateStr();
  const ext = format === 'XLSX' ? 'xlsx' : format.toLowerCase();
  const safeName = String(s.name || 'Report').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/_+/g, '_');
  const filename = `${safeName}_${today}.${ext}`;

  const payload = { companyId };
  let fetchRes: any;
  if (reportPath === '/reports/profit-loss') {
    fetchRes = await window.api.invoke('report:profit-loss', payload);
  } else if (reportPath === '/reports/balance-sheet') {
    fetchRes = await window.api.invoke('report:balance-sheet', payload);
  } else if (reportPath === '/reports/cash-flow') {
    fetchRes = await window.api.invoke('report:cash-flow', payload);
  } else if (reportPath === '/reports/fund-flow') {
    fetchRes = await window.api.invoke('report:fund-flow', payload);
  } else if (reportPath === '/reports/trial-balance') {
    fetchRes = await window.api.invoke('report:trial-balance', payload);
  } else if (reportPath === '/reports/stock') {
    fetchRes = await window.api.invoke('report:stock', { companyId, filters: {} });
  } else if (reportPath === '/reports/day-book') {
    fetchRes = await window.api.invoke('report:day-book', { companyId, dateStr: today });
  } else if (reportPath === '/reports/outstanding') {
    fetchRes = await window.api.invoke('report:outstanding', { companyId, type: 'RECEIVABLE' });
  }
  if (!fetchRes || !fetchRes.success) {
    return { success: false, error: fetchRes?.error || 'The report data could not be loaded.' };
  }
  const rawData = fetchRes.data ?? {};

  let res: any;
  if (format === 'PDF') {
    res = await window.api.invoke('system:print-pdf-direct', {
      html: generateReportHTML(reportPath, rawData, activeCompany),
      targetPath: s.destinationFolder,
      filename,
    });
  } else if (format === 'XLSX') {
    res = await window.api.invoke('system:save-file-direct', {
      targetPath: s.destinationFolder,
      filename,
      content: generateXLSXBase64(reportPath, rawData, activeCompany),
      encoding: 'base64',
    });
  } else {
    res = await window.api.invoke('system:save-file-direct', {
      targetPath: s.destinationFolder,
      filename,
      content: generateCSVContent(reportPath, rawData),
    });
  }

  if (!res || !res.success) {
    return { success: false, error: res?.error || 'The report file could not be saved.' };
  }

  const filePath = res.filePath || res.data?.filePath || '';
  const archives = readStoredList(reportArchivesKey(companyId));
  const newArchive = {
    id: Date.now().toString() + Math.random().toString(36).substring(2, 7),
    version: `v1.0.${archives.length + 1}`,
    name: s.name,
    date: new Date().toLocaleString('en-IN', { hour12: true }),
    format,
    trigger,
    params: `${activeCompany?.companyName ? `${activeCompany.companyName}, ` : ''}Saved Path: ${filePath || s.destinationFolder}`,
    filePath,
    timestamp: Date.now(),
  };
  try {
    localStorage.setItem(reportArchivesKey(companyId), JSON.stringify([newArchive, ...archives]));
    window.dispatchEvent(new Event('storage'));
  } catch {
    // storage unavailable; the file is still written
  }
  return { success: true, filePath };
};

/** Is a schedule due, given the date it last ran (YYYY-MM-DD)? */
const isScheduleDue = (s: any, today: Date): boolean => {
  const lastTriggered: string | undefined = s.lastTriggered;
  if (!lastTriggered) return false; // never auto-run a schedule with no baseline
  const todayStr = localDateStr(today);
  if (lastTriggered === todayStr) return false;
  const [y, m, d] = lastTriggered.split('-').map(Number);
  const lastDate = new Date(y, (m || 1) - 1, d || 1);
  const diffDays = Math.floor((today.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24));

  if (s.frequency === 'Daily') return diffDays >= 1;
  if (s.frequency === 'Weekly') return diffDays >= 7;
  if (s.frequency === 'Monthly') {
    return today.getFullYear() !== lastDate.getFullYear() || today.getMonth() !== lastDate.getMonth();
  }
  if (s.frequency === 'Quarterly') {
    return today.getFullYear() !== lastDate.getFullYear() || Math.floor(today.getMonth() / 3) !== Math.floor(lastDate.getMonth() / 3);
  }
  return false;
};

const RETRY_AFTER_MS = 60 * 60 * 1000;

export const useReportScheduler = () => {
  const { activeCompany, companyId } = useActiveCompany();
  const runningRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!companyId || !activeCompany) return;
    const key = reportSchedulesKey(companyId);

    const updateSchedule = (id: string, patch: Record<string, unknown>) => {
      const list = readStoredList(key).map((x: any) => (x.id === id ? { ...x, ...patch } : x));
      try {
        localStorage.setItem(key, JSON.stringify(list));
        window.dispatchEvent(new Event('storage'));
      } catch {
        // storage unavailable
      }
    };

    const runSchedulerCheck = () => {
      const today = new Date();
      for (const s of readStoredList(key)) {
        // Only user-created, active schedules for exportable reports
        if (!s || s.status !== 'ACTIVE' || !s.createdAt) continue;
        if (!SCHEDULABLE_REPORT_PATHS.includes(s.reportPath)) continue;
        if (runningRef.current.has(s.id)) continue;
        if (!isScheduleDue(s, today)) continue;
        if (s.lastAttemptAt && Date.now() - Number(s.lastAttemptAt) < RETRY_AFTER_MS) continue;

        runningRef.current.add(s.id);
        runReportExport(s, activeCompany, companyId, 'Auto Schedule')
          .then((res) => {
            if (res.success) {
              // Mark the run done only after the file was written.
              updateSchedule(s.id, { lastTriggered: localDateStr(today), lastError: null, lastAttemptAt: null });
            } else {
              console.error('Scheduled report export failed', s.name, res.error);
              updateSchedule(s.id, { lastError: res.error, lastAttemptAt: Date.now() });
            }
          })
          .catch((err) => {
            console.error('Scheduled report export failed', s.name, err);
            updateSchedule(s.id, { lastError: String(err?.message || err), lastAttemptAt: Date.now() });
          })
          .finally(() => {
            runningRef.current.delete(s.id);
          });
      }
    };

    runSchedulerCheck();
    const interval = setInterval(runSchedulerCheck, 60000);
    return () => clearInterval(interval);
  }, [companyId, activeCompany]);
};
