// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — GSTR-2 & ITC Reconciliation Page
// Phase 11.5: GSTR-2 & Supplier Invoice ITC reconciliation
// ═══════════════════════════════════════════════════════════════

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { UploadCloud, Calendar, RefreshCw, AlertTriangle, CheckCircle, HelpCircle, XCircle, Printer, Download, ArrowLeft, FileText } from 'lucide-react';
import { useIpc } from '../../hooks/useIpc';
import { useActiveCompany } from '../../hooks/useActiveCompany';
import { Input, Button } from '../../components/ui';
import { DataGrid, Column } from '../../components/ui/DataGrid';

type Gstr2Tab = 'RECONCILE' | 'INPUT_REG' | 'OUTPUT_REG';

export const Gstr2ReconciliationPage: React.FC = () => {
  const { companyId, activeCompany } = useActiveCompany();
  const navigate = useNavigate();

  // Get current financial year dates
  const now = new Date();
  const fyStart = now.getMonth() >= 3
    ? `${now.getFullYear()}-04-01`
    : `${now.getFullYear() - 1}-04-01`;
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  const [startDate, setStartDate] = useState(fyStart);
  const [endDate, setEndDate] = useState(todayStr);
  const [activeTab, setActiveTab] = useState<Gstr2Tab>('RECONCILE');
  const [showPrintPreview, setShowPrintPreview] = useState(false);
  
  // GSTR-2B Data state. The upload is stored per company and return period
  // (MMYYYY) in the database, never in shared browser storage (G2B-05).
  const [gstr2bList, setGstr2bList] = useState<any[]>([]);
  const [uploadFileName, setUploadFileName] = useState<string>('');
  const [uploadError, setUploadError] = useState<string>('');

  // The return period being reconciled: the month of the "to" date.
  const returnPeriod = useMemo(() => {
    const [y, m] = endDate.split('-');
    return y && m ? `${m}${y}` : '';
  }, [endDate]);

  // IPC Hooks
  const { data: registersData, loading: regLoading, invoke: getGstRegisters } = useIpc<any>('report:gst-registers');
  const { data: recData, loading: recLoading, invoke: reconcileItc } = useIpc<any>('report:reconcile-itc');

  const refreshRegisters = useCallback(async () => {
    if (!companyId) return;
    await getGstRegisters({ companyId, startDate, endDate });
  }, [companyId, startDate, endDate, getGstRegisters]);

  useEffect(() => {
    refreshRegisters();
  }, [refreshRegisters]);

  const triggerDirectPrint = () => {
    setTimeout(() => {
      window.print();
    }, 100);
  };

  const handleExportPDF = async () => {
    setShowPrintPreview(true);
    setTimeout(async () => {
      try {
        const res = await window.api.invoke('system:print-to-pdf', {
          filename: `GSTR2B_Reconciliation_${startDate}_to_${endDate}.pdf`
        }) as any;
        if (res && !res.success && res.error !== 'Cancelled') {
          alert(res.error || 'Failed to export PDF');
        }
      } catch (err: any) {
        console.error(err);
      } finally {
        setShowPrintPreview(false);
      }
    }, 500);
  };

  // Load the 2B saved for this company and return period.
  useEffect(() => {
    let cancelled = false;
    setGstr2bList([]);
    setUploadFileName('');
    setUploadError('');
    if (!companyId || !returnPeriod) return;
    window.api.invoke('report:gstr2b-get', { companyId, period: returnPeriod }).then((res: any) => {
      if (cancelled || !res?.success || !res.data) return;
      setGstr2bList(Array.isArray(res.data.rows) ? res.data.rows : []);
      setUploadFileName(res.data.fileName || `GSTR-2B ${returnPeriod}`);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [companyId, returnPeriod]);

  // Run reconciliation whenever date filters, company, or uploaded list changes
  useEffect(() => {
    if (companyId) {
      reconcileItc({ companyId, gstr2bList: gstr2bList || [], startDate, endDate });
    }
  }, [companyId, gstr2bList, startDate, endDate, reconcileItc]);

  const handleDownloadSample = () => {
    const sampleData = {
      b2b: [
        {
          ctin: "24SUPPLIER1234A",
          inv: [
            {
              inum: "PUR-001",
              idt: "05-07-2026",
              val: 100250,
              itms: [
                {
                  itm_det: {
                    rt: 0.25,
                    txval: 100000,
                    iamt: 0,
                    camt: 125,
                    samt: 125,
                    csamt: 0
                  }
                }
              ]
            }
          ]
        }
      ]
    };
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(sampleData, null, 2));
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute("href", dataStr);
    downloadAnchor.setAttribute("download", "sample_gstr2b.json");
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
  };

  const handleDownloadSampleCsv = () => {
    const csvContent = "Supplier GSTIN,Invoice Number,Invoice Date,Total Value,Taxable Value,CGST,SGST,IGST\n24SUPPLIER1234A,PUR-001,05-07-2026,100250,100000,125,125,0\n";
    const dataStr = "data:text/csv;charset=utf-8," + encodeURIComponent(csvContent);
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute("href", dataStr);
    downloadAnchor.setAttribute("download", "sample_gstr2b.csv");
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
  };

  const handleClearFile = async () => {
    if (companyId && returnPeriod) {
      await window.api.invoke('report:gstr2b-delete', { companyId, period: returnPeriod });
    }
    setGstr2bList([]);
    setUploadFileName('');
    setUploadError('');
  };

  // Robust CSV line parser handling quotes and commas
  const parseCsvLine = (line: string): string[] => {
    const cells: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === '"') {
        inQuotes = !inQuotes;
      } else if (char === ',' && !inQuotes) {
        cells.push(cur.trim().replace(/^"|"$/g, ''));
        cur = '';
      } else {
        cur += char;
      }
    }
    cells.push(cur.trim().replace(/^"|"$/g, ''));
    return cells;
  };

  // dd-mm-yyyy (portal) or yyyy-mm-dd -> yyyy-mm-dd
  const toIsoDate = (v: any): string => {
    const t = String(v || '').trim();
    const m = t.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    return /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : '';
  };

  // Keeps the minus sign: "-750" and "(750)" are negative.
  const parseSigned = (raw: any): number => {
    const t = String(raw ?? '').trim();
    if (!t) return 0;
    const neg = /^\(.*\)$/.test(t) || /^[^0-9]*-/.test(t);
    const n = Number(t.replace(/[^0-9.]/g, '')) || 0;
    return neg ? -n : n;
  };

  const buildRow = (o: {
    ctin: string; tradeName?: string; inum: string; dt: string; val: number; txval: number;
    igst: number; cgst: number; sgst: number; cess: number; isNote: boolean;
  }) => ({
    partyGstin: o.ctin,
    gstin: o.ctin,
    ctin: o.ctin,
    partyName: o.tradeName || '',
    billNo: o.inum,
    invoiceNumber: o.inum,
    inum: o.inum,
    invoiceDate: toIsoDate(o.dt),
    idt: o.dt,
    val: o.val,
    portalTaxable: o.txval,
    taxableValue: o.txval,
    txval: o.txval,
    portalTax: o.igst + o.cgst + o.sgst,
    igst: o.igst,
    cgst: o.cgst,
    sgst: o.sgst,
    iamt: o.igst,
    camt: o.cgst,
    samt: o.sgst,
    csamt: o.cess,
    docType: o.isNote ? 'CN' : 'INV',
  });

  // Sum every item line of a portal document (2B uses items[], the offline tool itms[].itm_det).
  const sumLines = (doc: any) => {
    const lines: any[] = Array.isArray(doc.items)
      ? doc.items
      : Array.isArray(doc.itms)
        ? doc.itms.map((i: any) => i.itm_det || i)
        : [doc];
    const t = { txval: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 };
    for (const l of lines) {
      t.txval += Number(l.txval ?? 0);
      t.igst += Number(l.igst ?? l.iamt ?? 0);
      t.cgst += Number(l.cgst ?? l.camt ?? 0);
      t.sgst += Number(l.sgst ?? l.samt ?? 0);
      t.cess += Number(l.cess ?? l.csamt ?? 0);
    }
    return t;
  };

  const loadRows = async (rows: any[], fileName: string, period: string, recipientGstin: string) => {
    if (!companyId) return;
    const res: any = await window.api.invoke('report:gstr2b-save', { companyId, period, fileName, recipientGstin, rows });
    if (!res?.success) {
      setUploadError(String(res?.error || 'Could not save the GSTR-2B file.'));
      return;
    }
    setUploadError('');
    setUploadFileName(fileName);
    setGstr2bList(rows);
    // Reconcile the month the file belongs to.
    const mm = period.slice(0, 2);
    const yy = period.slice(2);
    const last = new Date(Number(yy), Number(mm), 0).getDate();
    setStartDate(`${yy}-${mm}-01`);
    setEndDate(`${yy}-${mm}-${String(last).padStart(2, '0')}`);
  };

  // Handle portal GSTR-2B JSON or CSV file upload
  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    setUploadError('');

    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        const text = event.target?.result as string;
        const fallbackPeriod = returnPeriod;

        if (file.name.toLowerCase().endsWith('.csv')) {
          const rawLines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
          if (rawLines.length < 2) throw new Error('The CSV file is empty.');

          const headers = parseCsvLine(rawLines[0]).map(h => h.toLowerCase());
          const ctinIdx = headers.findIndex(h => h.includes('gstin') || h.includes('supplier') || h.includes('party'));
          const inumIdx = headers.findIndex(h => h.includes('invoice') || h.includes('bill') || h.includes('inum') || h.includes('number') || h.includes('no'));
          const idtIdx = headers.findIndex(h => h.includes('date') || h.includes('idt'));
          const valIdx = headers.findIndex(h => h.includes('total') || h.includes('val') || h.includes('amount'));
          const txvalIdx = headers.findIndex(h => h.includes('taxable') || h.includes('txval'));
          const iamtIdx = headers.findIndex(h => h.includes('igst') || h.includes('integrated'));
          const camtIdx = headers.findIndex(h => h.includes('cgst') || h.includes('central'));
          const samtIdx = headers.findIndex(h => h.includes('sgst') || h.includes('state'));

          const rows: any[] = [];
          for (let i = 1; i < rawLines.length; i++) {
            const row = parseCsvLine(rawLines[i]);
            if (row.length < 2) continue;
            const ctin = ctinIdx !== -1 ? row[ctinIdx] : '';
            const inum = inumIdx !== -1 ? row[inumIdx] : (row[1] || '');
            const idt = idtIdx !== -1 ? row[idtIdx] : '';
            const val = valIdx !== -1 ? parseSigned(row[valIdx]) : 0;
            const txval = txvalIdx !== -1 ? parseSigned(row[txvalIdx]) : val;
            const igst = iamtIdx !== -1 ? parseSigned(row[iamtIdx]) : 0;
            const cgst = camtIdx !== -1 ? parseSigned(row[camtIdx]) : 0;
            const sgst = samtIdx !== -1 ? parseSigned(row[samtIdx]) : 0;
            if (!inum && !ctin && txval === 0) continue;
            rows.push(buildRow({ ctin: ctin.trim().toUpperCase(), inum, dt: idt, val, txval, igst, cgst, sgst, cess: 0, isNote: txval < 0 || igst + cgst + sgst < 0 }));
          }
          if (rows.length === 0) throw new Error('No invoice rows were found in the CSV file.');
          await loadRows(rows, file.name, fallbackPeriod, '');
          return;
        }

        const json = JSON.parse(text);
        const root = json?.data?.docdata ? json.data : json?.docdata ? json : json?.data ?? json;
        const docdata = root?.docdata || root;
        const recipientGstin = String(root?.gstin || json?.gstin || '').trim().toUpperCase();
        const rtn = String(root?.rtnprd || json?.rtnprd || '').trim();
        const period = /^\d{6}$/.test(rtn) ? rtn : fallbackPeriod;

        const rows: any[] = [];
        const b2b: any[] = Array.isArray(docdata?.b2b) ? docdata.b2b : Array.isArray(json?.b2b) ? json.b2b : [];
        for (const sup of b2b) {
          const ctin = String(sup.ctin || sup.gstin || '').trim().toUpperCase();
          for (const inv of sup.inv || sup.invoices || []) {
            const t = sumLines(inv);
            rows.push(buildRow({
              ctin, tradeName: sup.trdnm, inum: String(inv.inum || ''), dt: inv.dt || inv.idt,
              val: Number(inv.val || 0), ...t, isNote: false,
            }));
          }
        }
        // Credit / debit notes: a credit note reduces ITC, so it keeps its minus sign (G2B-03).
        const cdnr: any[] = Array.isArray(docdata?.cdnr) ? docdata.cdnr : [];
        for (const sup of cdnr) {
          const ctin = String(sup.ctin || sup.gstin || '').trim().toUpperCase();
          for (const nt of sup.nt || sup.notes || []) {
            const t = sumLines(nt);
            const sign = String(nt.typ || nt.ntty || 'C').toUpperCase().startsWith('D') ? 1 : -1;
            rows.push(buildRow({
              ctin, tradeName: sup.trdnm, inum: String(nt.ntnum || nt.nt_num || ''), dt: nt.dt || nt.nt_dt,
              val: sign * Math.abs(Number(nt.val || 0)),
              txval: sign * Math.abs(t.txval), igst: sign * Math.abs(t.igst), cgst: sign * Math.abs(t.cgst),
              sgst: sign * Math.abs(t.sgst), cess: sign * Math.abs(t.cess), isNote: sign < 0,
            }));
          }
        }

        if (rows.length === 0 && Array.isArray(json)) {
          await loadRows(json, file.name, fallbackPeriod, '');
          return;
        }
        if (rows.length === 0) throw new Error('No B2B invoices or credit notes were found in this file.');
        await loadRows(rows, file.name, period, recipientGstin);
      } catch (err: any) {
        setUploadError(err instanceof SyntaxError ? 'This is not a valid GSTR-2B JSON/CSV file.' : (err?.message || 'This is not a valid GSTR-2B JSON/CSV file.'));
      } finally {
        input.value = '';
      }
    };
    reader.readAsText(file);
  };

  // Registers columns
  const registerColumns = useMemo<Column<any>[]>(() => [
    { key: 'date', header: 'DATE', sortable: true },
    { key: 'invoiceNo', header: 'BILL / INV NO', sortable: true, render: (row) => row.invoiceNo || row.billNo || row.voucherNumber || '—' },
    { key: 'partyName', header: 'PARTY NAME', sortable: true, render: (row) => row.partyName || '—' },
    { key: 'partyGstin', header: 'GSTIN', align: 'center', render: (row) => row.partyGstin || row.gstin || 'URP' },
    { 
      key: 'taxableValue', 
      header: 'TAXABLE VALUE', 
      align: 'right',
      render: (row) => `₹${(Number(row.taxableValue) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`
    },
    { 
      key: 'cgst', 
      header: 'CGST', 
      align: 'right',
      render: (row) => row.cgst > 0 ? `₹${(Number(row.cgst) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'
    },
    { 
      key: 'sgst', 
      header: 'SGST', 
      align: 'right',
      render: (row) => row.sgst > 0 ? `₹${(Number(row.sgst) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'
    },
    { 
      key: 'igst', 
      header: 'IGST', 
      align: 'right',
      render: (row) => row.igst > 0 ? `₹${(Number(row.igst) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'
    },
    { 
      key: 'netAmount', 
      header: 'NET AMOUNT', 
      align: 'right',
      render: (row) => <span style={{ fontWeight: 600 }}>₹{(Number(row.netAmount || row.grossAmount) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
    },
  ], []);

  // Reconciliation columns
  const reconcileColumns = useMemo<Column<any>[]>(() => [
    { key: 'partyGstin', header: 'SUPPLIER GSTIN', sortable: true, render: (row) => row.partyGstin || row.gstin || '—' },
    { key: 'billNo', header: 'BILL NO', sortable: true, render: (row) => row.billNo || row.invoiceNumber || '—' },
    { key: 'partyName', header: 'PARTY NAME', render: (row) => row.partyName || '—' },
    { 
      key: 'localTaxable', 
      header: 'TAXABLE (BOOKS)', 
      align: 'right',
      render: (row) => row.localTaxable != null ? `₹${(Number(row.localTaxable) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'
    },
    { 
      key: 'localTax', 
      header: 'TAX (BOOKS)', 
      align: 'right',
      render: (row) => row.localTax != null ? `₹${(Number(row.localTax) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'
    },
    { 
      key: 'portalTaxable', 
      header: 'TAXABLE (GSTR-2B)', 
      align: 'right',
      render: (row) => row.portalTaxable != null ? `₹${(Number(row.portalTaxable) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'
    },
    { 
      key: 'portalTax', 
      header: 'TAX (GSTR-2B)', 
      align: 'right',
      render: (row) => row.portalTax != null ? `₹${(Number(row.portalTax) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '—'
    },
    { 
      key: 'status', 
      header: 'STATUS', 
      align: 'center',
      render: (row) => {
        const statusColors: Record<string, { bg: string; text: string; icon: React.ReactNode }> = {
          MATCHED: { bg: 'var(--color-success-light)', text: 'var(--color-success)', icon: <CheckCircle size={14} /> },
          MISMATCH: { bg: 'var(--color-warning-light)', text: 'var(--color-warning)', icon: <AlertTriangle size={14} /> },
          MISSING_IN_PORTAL: { bg: 'var(--color-bg-card)', text: 'var(--color-text-secondary)', icon: <HelpCircle size={14} /> },
          NOT_IN_BOOKS: { bg: 'var(--color-error-light)', text: 'var(--color-error)', icon: <XCircle size={14} /> },
        };
        const cfg = statusColors[row.status] || { bg: '#f1f5f9', text: '#64748b', icon: null };
        return (
          <span style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            background: cfg.bg,
            color: cfg.text,
            padding: '2px 8px',
            borderRadius: '12px',
            fontSize: '11px',
            fontWeight: 700
          }}>
            {cfg.icon}
            {row.status ? row.status.replace(/_/g, ' ') : '—'}
          </span>
        );
      }
    },
    {
      key: 'actions',
      header: 'ACTION',
      align: 'center',
      render: (row) => {
        if (row.status === 'NOT_IN_BOOKS' && !row.isNote) {
          return (
            <Button
              variant="primary"
              size="sm"
              onClick={() => navigate('/transactions/purchases/new', {
                state: {
                  prefill: {
                    supplierGstin: row.partyGstin,
                    billNumber: row.billNo,
                    // Date and currency of the 2B document, not today / USD (G2B-06).
                    invoiceDate: row.billDate || undefined,
                    transactionCurrency: 'INR',
                    exchangeRate: 1,
                    totalGrossAmount: row.portalTaxable,
                    totalTax: row.portalTax
                  }
                }
              })}
            >
              Record Purchase
            </Button>
          );
        }
        if (row.purchaseId) {
          return (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate(`/transactions/purchases/${row.purchaseId}`)}
            >
              View Bill
            </Button>
          );
        }
        return '—';
      }
    },
  ], [navigate]);

  const gridData = useMemo(() => {
    if (activeTab === 'INPUT_REG') return registersData?.inputRegister || registersData?.purchaseRegister || [];
    if (activeTab === 'OUTPUT_REG') return registersData?.outputRegister || registersData?.salesRegister || [];
    return recData?.reconciledList || [];
  }, [activeTab, registersData, recData]);

  const gridColumns = useMemo(() => {
    if (activeTab === 'RECONCILE') return reconcileColumns;
    return registerColumns;
  }, [activeTab, reconcileColumns, registerColumns]);

  const fmt0 = (v?: number) => (Number(v) || 0).toLocaleString('en-IN');
  const fmt = (v?: number) => (Number(v) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const s = recData?.summary ?? { matchedItc: 0, mismatchItc: 0, supplierPendingItc: 0, notInBooksItc: 0, totalLocalItc: 0 };

  // ── Print Preview Mode ──
  if (showPrintPreview && activeCompany) {
    return createPortal(
      <div id="print-preview-root" style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: '100vw',
        height: '100vh',
        background: '#f1f5f9',
        zIndex: 99999,
        overflowY: 'auto',
        padding: '32px 24px 64px 24px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        boxSizing: 'border-box'
      }}>
        <style dangerouslySetInnerHTML={{ __html: `
          @media print {
            @page { size: A4 portrait; margin: 15mm; }
            body { background: #ffffff !important; padding: 0 !important; margin: 0 !important; }
            .no-print { display: none !important; }
            #print-preview-root {
              position: static !important;
              background: transparent !important;
              padding: 0 !important;
              margin: 0 !important;
              width: auto !important;
              height: auto !important;
              overflow: visible !important;
            }
            .print-page {
              padding: 5mm 0 !important;
              border: none !important;
              margin: 0 !important;
              width: 100% !important;
              max-width: 100% !important;
              box-shadow: none !important;
              min-height: auto !important;
              height: auto !important;
              background: transparent !important;
              border-radius: 0 !important;
            }
          }
        `}} />

        <div className="no-print" style={{ 
          display: 'flex', 
          justifyContent: 'space-between', 
          alignItems: 'center',
          width: '100%',
          maxWidth: '960px',
          marginBottom: '20px', 
          padding: '12px 24px', 
          background: 'var(--color-surface)', 
          border: '1px solid var(--color-border)', 
          borderRadius: '8px',
          boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)',
          boxSizing: 'border-box'
        }}>
          <Button variant="ghost" onClick={() => setShowPrintPreview(false)} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <ArrowLeft size={16} /> Back to Page
          </Button>
          <div style={{ display: 'flex', gap: '8px' }}>
            <Button variant="ghost" onClick={handleExportPDF} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Download size={16} /> Export PDF
            </Button>
            <Button variant="primary" onClick={triggerDirectPrint} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Printer size={16} /> Print
            </Button>
          </div>
        </div>

        <div id="print-area" className="print-page" style={{
          background: '#ffffff',
          border: '1px solid var(--color-border)',
          borderRadius: '8px',
          boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
          padding: '20mm',
          width: '100%',
          maxWidth: '960px',
          boxSizing: 'border-box',
          color: '#1e293b'
        }}>
          {/* Header */}
          <div style={{ borderBottom: '2px solid #0f172a', paddingBottom: '16px', marginBottom: '24px' }}>
            <h2 style={{ fontSize: '22px', fontWeight: 800, margin: 0, textTransform: 'uppercase', color: '#0f172a' }}>
              {activeCompany.companyName}
            </h2>
            <p style={{ margin: '4px 0 0', color: '#475569', fontSize: '12px' }}>
              {activeCompany.addressLine1} {activeCompany.addressLine2 && `, ${activeCompany.addressLine2}`} | {activeCompany.city} - {activeCompany.pincode}
            </p>
            {activeCompany.gstinNumber && (
              <p style={{ margin: '2px 0 0', color: '#0f172a', fontSize: '12px', fontWeight: 600 }}>
                GSTIN: {activeCompany.gstinNumber}
              </p>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '16px', fontSize: '13px', fontWeight: 600 }}>
              <span style={{ color: 'var(--color-primary)' }}>
                {activeTab === 'RECONCILE' && 'GSTR-2B & ITC RECONCILIATION STATEMENT'}
                {activeTab === 'INPUT_REG' && 'INPUT GST REGISTER (PURCHASES)'}
                {activeTab === 'OUTPUT_REG' && 'OUTPUT GST REGISTER (SALES)'}
              </span>
              <span>PERIOD: {startDate} TO {endDate}</span>
            </div>
          </div>

          {/* Table */}
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
            <thead>
              {activeTab === 'RECONCILE' && (
                <tr style={{ background: '#f8fafc', borderBottom: '2px solid #0f172a', fontWeight: 700 }}>
                  <th style={{ textAlign: 'left', padding: '6px' }}>Supplier GSTIN</th>
                  <th style={{ textAlign: 'left', padding: '6px' }}>Bill No</th>
                  <th style={{ textAlign: 'left', padding: '6px' }}>Party Name</th>
                  <th style={{ textAlign: 'right', padding: '6px' }}>Taxable (Books)</th>
                  <th style={{ textAlign: 'right', padding: '6px' }}>Tax (Books)</th>
                  <th style={{ textAlign: 'right', padding: '6px' }}>Taxable (Portal)</th>
                  <th style={{ textAlign: 'right', padding: '6px' }}>Tax (Portal)</th>
                  <th style={{ textAlign: 'center', padding: '6px' }}>Status</th>
                </tr>
              )}
              {(activeTab === 'INPUT_REG' || activeTab === 'OUTPUT_REG') && (
                <tr style={{ background: '#f8fafc', borderBottom: '2px solid #0f172a', fontWeight: 700 }}>
                  <th style={{ textAlign: 'left', padding: '6px' }}>Date</th>
                  <th style={{ textAlign: 'left', padding: '6px' }}>Voucher No</th>
                  <th style={{ textAlign: 'left', padding: '6px' }}>Party Name</th>
                  <th style={{ textAlign: 'center', padding: '6px' }}>GSTIN</th>
                  <th style={{ textAlign: 'right', padding: '6px' }}>Taxable Value</th>
                  <th style={{ textAlign: 'right', padding: '6px' }}>CGST</th>
                  <th style={{ textAlign: 'right', padding: '6px' }}>SGST</th>
                  <th style={{ textAlign: 'right', padding: '6px' }}>IGST</th>
                  <th style={{ textAlign: 'right', padding: '6px' }}>Net Amount</th>
                </tr>
              )}
            </thead>
            <tbody>
              {activeTab === 'RECONCILE' && gridData.map((row: any, idx: number) => (
                <tr key={idx} style={{ borderBottom: '1px solid #e2e8f0' }}>
                  <td style={{ padding: '6px' }}>{row.partyGstin || '—'}</td>
                  <td style={{ padding: '6px' }}>{row.billNo || '—'}</td>
                  <td style={{ padding: '6px' }}>{row.partyName || '—'}</td>
                  <td style={{ textAlign: 'right', padding: '6px' }}>{row.localTaxable != null ? `₹${fmt(row.localTaxable)}` : '—'}</td>
                  <td style={{ textAlign: 'right', padding: '6px' }}>{row.localTax != null ? `₹${fmt(row.localTax)}` : '—'}</td>
                  <td style={{ textAlign: 'right', padding: '6px' }}>{row.portalTaxable != null ? `₹${fmt(row.portalTaxable)}` : '—'}</td>
                  <td style={{ textAlign: 'right', padding: '6px' }}>{row.portalTax != null ? `₹${fmt(row.portalTax)}` : '—'}</td>
                  <td style={{ textAlign: 'center', padding: '6px', fontWeight: 700 }}>{row.status ? row.status.replace(/_/g, ' ') : '—'}</td>
                </tr>
              ))}
              {(activeTab === 'INPUT_REG' || activeTab === 'OUTPUT_REG') && gridData.map((row: any, idx: number) => (
                <tr key={idx} style={{ borderBottom: '1px solid #e2e8f0' }}>
                  <td style={{ padding: '6px' }}>{row.date || '—'}</td>
                  <td style={{ padding: '6px' }}>{row.invoiceNo || row.billNo || row.voucherNumber || '—'}</td>
                  <td style={{ padding: '6px' }}>{row.partyName || '—'}</td>
                  <td style={{ textAlign: 'center', padding: '6px' }}>{row.partyGstin || row.gstin || 'URP'}</td>
                  <td style={{ textAlign: 'right', padding: '6px' }}>₹{fmt(row.taxableValue)}</td>
                  <td style={{ textAlign: 'right', padding: '6px' }}>{row.cgst > 0 ? `₹${fmt(row.cgst)}` : '—'}</td>
                  <td style={{ textAlign: 'right', padding: '6px' }}>{row.sgst > 0 ? `₹${fmt(row.sgst)}` : '—'}</td>
                  <td style={{ textAlign: 'right', padding: '6px' }}>{row.igst > 0 ? `₹${fmt(row.igst)}` : '—'}</td>
                  <td style={{ textAlign: 'right', padding: '6px', fontWeight: 700 }}>₹{fmt(row.netAmount || row.grossAmount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>,
      document.body
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ fontSize: '24px', fontWeight: 700, color: 'var(--color-text)' }}>GSTR-2 & ITC Reconciliation</h1>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
            Reconcile recorded input tax credit (ITC) books against supplier filings.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px' }}>
          <Button variant="ghost" onClick={handleDownloadSample} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Download size={16} /> Sample JSON
          </Button>
          <Button variant="ghost" onClick={handleDownloadSampleCsv} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <FileText size={16} /> Sample CSV
          </Button>
          <Button variant="ghost" onClick={() => setShowPrintPreview(true)} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Printer size={16} /> Print / Preview
          </Button>
          <Button variant="primary" onClick={refreshRegisters} disabled={regLoading || recLoading} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <RefreshCw size={16} className={regLoading || recLoading ? 'animate-spin' : ''} /> Refresh Registers
          </Button>
        </div>
      </div>

      {/* Date Filters */}
      <div style={{
        display: 'flex',
        gap: '16px',
        padding: '16px 20px',
        background: 'var(--color-surface)',
        border: '1px solid var(--color-border)',
        borderRadius: '8px',
        alignItems: 'center',
        flexWrap: 'wrap'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Calendar size={16} style={{ color: 'var(--color-text-secondary)' }} />
          <span style={{ fontSize: '13px', fontWeight: 600 }}>Period Select:</span>
        </div>
        <div style={{ width: '160px' }}>
          <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} label="" />
        </div>
        <span style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>to</span>
        <div style={{ width: '160px' }}>
          <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} label="" />
        </div>
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', borderBottom: '1px solid var(--color-border)', gap: '4px' }}>
        <button
          onClick={() => setActiveTab('RECONCILE')}
          style={{
            padding: '10px 16px',
            fontSize: '13px',
            fontWeight: activeTab === 'RECONCILE' ? 700 : 500,
            color: activeTab === 'RECONCILE' ? 'var(--color-primary)' : 'var(--color-text-secondary)',
            borderBottom: activeTab === 'RECONCILE' ? '2px solid var(--color-primary)' : 'none',
            background: 'none',
            cursor: 'pointer',
          }}
        >
          ITC Reconciliation
        </button>
        <button
          onClick={() => setActiveTab('INPUT_REG')}
          style={{
            padding: '10px 16px',
            fontSize: '13px',
            fontWeight: activeTab === 'INPUT_REG' ? 700 : 500,
            color: activeTab === 'INPUT_REG' ? 'var(--color-primary)' : 'var(--color-text-secondary)',
            borderBottom: activeTab === 'INPUT_REG' ? '2px solid var(--color-primary)' : 'none',
            background: 'none',
            cursor: 'pointer',
          }}
        >
          Input GST Register (Purchases)
        </button>
        <button
          onClick={() => setActiveTab('OUTPUT_REG')}
          style={{
            padding: '10px 16px',
            fontSize: '13px',
            fontWeight: activeTab === 'OUTPUT_REG' ? 700 : 500,
            color: activeTab === 'OUTPUT_REG' ? 'var(--color-primary)' : 'var(--color-text-secondary)',
            borderBottom: activeTab === 'OUTPUT_REG' ? '2px solid var(--color-primary)' : 'none',
            background: 'none',
            cursor: 'pointer',
          }}
        >
          Output GST Register (Sales)
        </button>
      </div>

      {/* Tab Context Block */}
      {activeTab === 'RECONCILE' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* File Upload Zone */}
          {!uploadFileName ? (
            <div style={{
              background: 'var(--color-surface)',
              border: '2px dashed var(--color-border)',
              borderRadius: '8px',
              padding: '24px',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
              cursor: 'pointer',
              position: 'relative'
            }}>
              <input
                type="file"
                accept=".json,.csv"
                onChange={handleFileUpload}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: '100%',
                  opacity: 0,
                  cursor: 'pointer'
                }}
              />
              <UploadCloud size={32} style={{ color: 'var(--color-primary)' }} />
              <h4 style={{ fontSize: '14px', fontWeight: 700 }}>
                Upload GSTR-2B JSON / CSV file
              </h4>
              <p style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                Drag and drop the official portal offline utility JSON or CSV return file here to reconcile.
              </p>
            </div>
          ) : (
            <div style={{
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              borderRadius: '8px',
              padding: '16px 20px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              borderLeft: '4px solid var(--color-primary)'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <CheckCircle size={20} style={{ color: 'var(--color-primary)' }} />
                <div>
                  <h4 style={{ fontSize: '14px', fontWeight: 700, color: 'var(--color-text)' }}>
                    Active File: {uploadFileName}
                  </h4>
                  <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                    {gstr2bList.length} records loaded for {returnPeriod.slice(0, 2)}/{returnPeriod.slice(2)}
                    {recData?.summary ? `: ${recData.summary.matchedCount ?? 0} matched, ${recData.summary.mismatchCount ?? 0} mismatched, ${recData.summary.notInBooksCount ?? 0} not in books.` : '.'}
                  </p>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <div style={{ position: 'relative' }}>
                  <Button variant="ghost" size="sm" style={{ color: 'var(--color-primary)' }}>
                    Upload Different File
                  </Button>
                  <input
                    type="file"
                    accept=".json,.csv"
                    onChange={handleFileUpload}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: '100%',
                      opacity: 0,
                      cursor: 'pointer'
                    }}
                  />
                </div>
                <Button variant="ghost" size="sm" onClick={handleClearFile} style={{ color: 'var(--color-error)' }}>
                  Remove File
                </Button>
              </div>
            </div>
          )}



          {(recData?.summary?.excludedUnregistered ?? 0) > 0 && (
            <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
              {recData.summary.excludedUnregistered} purchase bill(s) from unregistered or overseas suppliers are not part of GSTR-2B and are left out of this reconciliation.
            </p>
          )}
          {uploadError && (
            <div style={{ background: 'var(--color-error-light)', color: 'var(--color-error)', border: '1px solid var(--color-error)', borderRadius: '8px', padding: '10px 14px', fontSize: '13px', fontWeight: 600 }}>
              {uploadError}
            </div>
          )}

          {/* Reconciliation Summary Cards */}
          {gstr2bList.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px' }}>
              <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '8px', padding: '16px', borderLeft: '4px solid var(--color-success)' }}>
                <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)', textTransform: 'uppercase', fontWeight: 600 }}>Matched ITC</span>
                <p style={{ fontSize: '20px', fontWeight: 800, color: 'var(--color-success)', marginTop: '4px' }}>₹{fmt0(s.matchedItc)}</p>
              </div>
              <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '8px', padding: '16px', borderLeft: '4px solid var(--color-warning)' }}>
                <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)', textTransform: 'uppercase', fontWeight: 600 }}>Mismatch ITC</span>
                <p style={{ fontSize: '20px', fontWeight: 800, color: 'var(--color-warning)', marginTop: '4px' }}>₹{fmt0(s.mismatchItc)}</p>
              </div>
              <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '8px', padding: '16px', borderLeft: '4px solid #64748b' }}>
                <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)', textTransform: 'uppercase', fontWeight: 600 }}>Supplier Pending</span>
                <p style={{ fontSize: '20px', fontWeight: 800, color: '#64748b', marginTop: '4px' }}>₹{fmt0(s.supplierPendingItc)}</p>
              </div>
              <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '8px', padding: '16px', borderLeft: '4px solid var(--color-error)' }}>
                <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)', textTransform: 'uppercase', fontWeight: 600 }}>Not in Books</span>
                <p style={{ fontSize: '20px', fontWeight: 800, color: 'var(--color-error)', marginTop: '4px' }}>₹{fmt0(s.notInBooksItc)}</p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Grid Table */}
      <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '8px', padding: '20px' }}>
        <DataGrid
          columns={gridColumns}
          data={gridData}
          keyField="id"
          loading={activeTab === 'RECONCILE' ? recLoading : regLoading}
          emptyTitle="No Records Found"
          emptyDescription={
            activeTab === 'RECONCILE' && gstr2bList.length === 0
              ? 'Please upload a GSTR-2B JSON file to start the ITC reconciliation.'
              : 'No transactions found in selected period.'
          }
        />
      </div>
    </div>
  );
};
