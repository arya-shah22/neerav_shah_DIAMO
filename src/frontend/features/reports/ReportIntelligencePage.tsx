// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Report Intelligence & Automation Control Page
// Phase 11.9: Search Parser, Pinning, Scheduling & Archiving (Offline Edition)
// ═══════════════════════════════════════════════════════════════

import React, { useState, useEffect } from 'react';
import { Search, Star, Play, FileText, Archive, Calendar, Plus, Trash2, ArrowRight, Folder, ShieldCheck, CheckCircle, AlertTriangle, Printer, RefreshCw } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button, Input } from '../../components/ui';
import { useActiveCompany } from '../../hooks/useActiveCompany';
import {
  SCHEDULABLE_REPORT_PATHS,
  SCHEDULE_FORMATS,
  reportSchedulesKey,
  reportArchivesKey,
  readStoredList,
  localDateStr,
  runReportExport,
} from '../../hooks/useReportScheduler';

type IntelligenceTab = 'SEARCH_LIBRARY' | 'AUTOMATION' | 'ARCHIVES' | 'AUDIT';

interface ReportDefinition {
  path: string;
  name: string;
  category: string;
  desc: string;
}

const ALL_REPORTS: ReportDefinition[] = [
  { path: '/reports/ledger', name: 'General Ledger', category: 'Accounting', desc: 'Account statements and postings ledger details.' },
  { path: '/reports/trial-balance', name: 'Trial Balance', category: 'Accounting', desc: 'Debit vs. Credit check statement.' },
  { path: '/reports/profit-loss', name: 'Profit & Loss Account', category: 'Financial', desc: 'Revenue, Cost of Sales, and Operating Expenses margins.' },
  { path: '/reports/balance-sheet', name: 'Balance Sheet', category: 'Financial', desc: 'Asset, Liability, and Capital positions.' },
  { path: '/reports/cash-flow', name: 'Cash Flow Statement', category: 'Financial', desc: 'Direct Method Cash inflow and outflow categorization.' },
  { path: '/reports/fund-flow', name: 'Fund Flow Statement', category: 'Financial', desc: 'Working capital shifts and sources/applications of funds.' },
  { path: '/reports/outstanding', name: 'Outstanding Statements', category: 'Outstanding', desc: 'Party-wise receivables and payables tracker.' },
  { path: '/reports/stock', name: 'Stock Report', category: 'Inventory', desc: 'Available packets, shapes, weights, and cost valuations.' },
  { path: '/reports/gst', name: 'GST Dashboard', category: 'GST Compliance', desc: 'Overview of GSTR filing statuses and tax outputs.' },
  { path: '/reports/gstr1', name: 'GSTR-1 Report', category: 'GST Compliance', desc: 'Details of B2B and B2C sales for tax returns.' },
  { path: '/reports/gstr2', name: 'GSTR-2 & ITC Reconciliation', category: 'GST Compliance', desc: 'Reconciliation of purchase ITC inputs with GSTR-2B.' },
  { path: '/reports/gstr3b', name: 'GSTR-3B Summary', category: 'GST Compliance', desc: 'Aggregated monthly GSTR-3B tax calculation sheet.' },
  { path: '/reports/gst-analytics', name: 'GST Analytics', category: 'GST Compliance', desc: 'Historical tax output trends and rate analysis.' },
  { path: '/reports/tds-tcs', name: 'TDS & TCS', category: 'Direct Taxes', desc: 'Section breakdown and party-wise direct tax records.' },
  { path: '/reports/mis', name: 'MIS & Analytics', category: 'Management', desc: 'Today\'s KPIs, monthly transaction trends, and financial ratios.' },
  { path: '/reports/day-book', name: 'Day Book', category: 'Accounting', desc: 'Date-wise chronological ledger vouchers register.' }
];

export const ReportIntelligencePage: React.FC = () => {
  const navigate = useNavigate();
  const { activeCompany, companyId } = useActiveCompany();
  const [activeTab, setActiveTab] = useState<IntelligenceTab>('SEARCH_LIBRARY');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ReportDefinition[]>([]);
  const [searchSuggestion, setSearchSuggestion] = useState<{ text: string; path: string } | null>(null);

  // Persistence (localStorage)
  const [favorites, setFavorites] = useState<string[]>([]);
  const [schedules, setSchedules] = useState<any[]>([]);
  const [archives, setArchives] = useState<any[]>([]);
  // State for new schedule modal/inputs
  const [newSched, setNewSched] = useState({
    reportPath: '/reports/balance-sheet',
    destinationFolder: 'Documents/DIAMO_Auto_Exports',
    frequency: 'Monthly',
    format: 'PDF'
  });

  // Audit & System Validation States
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState<any>(null);
  const [validationHistory, setValidationHistory] = useState<any[]>([]);
  const [certifiedBy, setCertifiedBy] = useState('');

  useEffect(() => {
    // Load favorites
    const favs = localStorage.getItem('diamo_report_favs');
    if (favs) setFavorites(JSON.parse(favs));

    // Schedules and archives are kept per company (no demo entries).
    if (!companyId) {
      setSchedules([]);
      setArchives([]);
    } else {
      setSchedules(readStoredList(reportSchedulesKey(companyId)));

      // Load archives and filter out deleted files
      const parsed = readStoredList(reportArchivesKey(companyId));
      setArchives(parsed);
      if (parsed.length > 0) {
        window.api.invoke('system:filter-existing-files', { archives: parsed }).then((res: any) => {
          if (res && res.success && Array.isArray(res.archives)) {
            setArchives(res.archives);
            localStorage.setItem(reportArchivesKey(companyId), JSON.stringify(res.archives));
          }
        }).catch(() => undefined);
      }
    }

    // The old page-level "period lock" only lived in browser storage and locked nothing; drop its leftovers.
    try {
      localStorage.removeItem('diamo_period_locked');
      localStorage.removeItem('diamo_lock_date');
    } catch {
      // storage unavailable
    }

    // Load validation history
    if (companyId) {
      window.api.invoke('report:get-validation-history', { companyId }).then((res: any) => {
        if (res && res.success) {
          setValidationHistory(res.history);
        }
      });
    }
  }, [companyId]);

  // Synchronise state from background scheduler when updates occur in localStorage
  useEffect(() => {
    if (!companyId) return;
    const handleStorageChange = () => {
      setArchives(readStoredList(reportArchivesKey(companyId)));
      setSchedules(readStoredList(reportSchedulesKey(companyId)));
    };

    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, [companyId]);

  // Handle Search Input (Smart Query Parser)
  useEffect(() => {
    if (!searchQuery.trim()) {
      setSearchResults([]);
      setSearchSuggestion(null);
      return;
    }

    const q = searchQuery.toLowerCase();

    // 1. Keyword search matching
    const matches = ALL_REPORTS.filter(
      r => r.name.toLowerCase().includes(q) || r.category.toLowerCase().includes(q) || r.desc.toLowerCase().includes(q)
    );
    setSearchResults(matches);

    // 2. Natural Language Query Suggestion
    if (q.includes('debtor') || q.includes('outstanding') || q.includes('receivable') || q.includes('payable')) {
      setSearchSuggestion({ text: 'Go directly to Outstanding Statements with filters applied', path: '/reports/outstanding' });
    } else if (q.includes('loss') || q.includes('profit') || q.includes('income') || q.includes('expense')) {
      setSearchSuggestion({ text: 'Open Profit & Loss Account', path: '/reports/profit-loss' });
    } else if (q.includes('asset') || q.includes('capital') || q.includes('liability')) {
      setSearchSuggestion({ text: 'Open Balance Sheet', path: '/reports/balance-sheet' });
    } else if (q.includes('tax') || q.includes('gst') || q.includes('gstr')) {
      setSearchSuggestion({ text: 'Navigate to GST Dashboard', path: '/reports/gst' });
    } else if (q.includes('cash') || q.includes('bank') || q.includes('flow')) {
      setSearchSuggestion({ text: 'View Cash Flow Statement', path: '/reports/cash-flow' });
    } else if (q.includes('mis') || q.includes('analytics') || q.includes('ratio')) {
      setSearchSuggestion({ text: 'Go to MIS & Business Analytics', path: '/reports/mis' });
    } else {
      setSearchSuggestion(null);
    }
  }, [searchQuery]);

  // Toggle Favorite Pinned state
  const toggleFavorite = (path: string) => {
    let updated: string[];
    if (favorites.includes(path)) {
      updated = favorites.filter(f => f !== path);
    } else {
      updated = [...favorites, path];
    }
    setFavorites(updated);
    localStorage.setItem('diamo_report_favs', JSON.stringify(updated));
  };

  // Add Schedule
  const addSchedule = () => {
    if (!companyId) {
      alert('Open a company before creating a schedule.');
      return;
    }
    if (!newSched.destinationFolder.trim()) {
      alert('Please specify a target folder path for auto-exports.');
      return;
    }
    if (!SCHEDULABLE_REPORT_PATHS.includes(newSched.reportPath)) {
      alert('This report cannot be exported automatically.');
      return;
    }
    const reportName = ALL_REPORTS.find(r => r.path === newSched.reportPath)?.name || 'Report';
    const newRecord = {
      id: Date.now().toString(),
      name: reportName,
      reportPath: newSched.reportPath,
      destinationFolder: newSched.destinationFolder,
      frequency: newSched.frequency,
      format: newSched.format,
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
      // First automatic run is the next period; "Trigger Now" exports immediately.
      lastTriggered: localDateStr(),
    };
    const updated = [...readStoredList(reportSchedulesKey(companyId)), newRecord];
    setSchedules(updated);
    localStorage.setItem(reportSchedulesKey(companyId), JSON.stringify(updated));
  };

  // Remove Schedule
  const deleteSchedule = (id: string) => {
    if (!companyId) return;
    const target = schedules.find(s => s.id === id);
    if (!window.confirm(`Delete the schedule "${target?.name || ''}"? Files already exported are kept.`)) return;
    const updated = readStoredList(reportSchedulesKey(companyId)).filter((s: any) => s.id !== id);
    setSchedules(updated);
    localStorage.setItem(reportSchedulesKey(companyId), JSON.stringify(updated));
  };

  // Open Saved Version File Natively
  const openArchiveFile = async (a: any) => {
    let path = a.filePath;
    if (!path && a.params && a.params.includes('Saved Path: ')) {
      path = a.params.split('Saved Path: ')[1]?.trim();
    }
    if (!path) {
      alert('Error: No file path saved for this version archive.');
      return;
    }
    const res: any = await window.api.invoke('system:open-file', { filePath: path });
    if (!res.success) {
      alert(`Failed to open file: ${res.error}`);
    }
  };

  // Delete Archive Entry
  const deleteArchiveEntry = (id: string) => {
    if (!companyId) return;
    const updated = archives.filter(a => a.id !== id);
    setArchives(updated);
    localStorage.setItem(reportArchivesKey(companyId), JSON.stringify(updated));
  };

  // Run Health diagnostics reconciliation matrix
  const runHealthDiagnostics = async () => {
    if (!companyId) return;
    setValidating(true);
    try {
      const res: any = await window.api.invoke('report:run-health-checks', { companyId });
      if (res && res.success) {
        setValidationResult(res);
      } else {
        alert(`Validation check failed: ${res?.error || 'Unknown error'}`);
      }
    } catch (e: any) {
      alert(`Error running health checks: ${e.message}`);
    } finally {
      setValidating(false);
    }
  };

  // Sign and Certify report validation certificate
  const signAndCertify = async () => {
    if (!companyId || !validationResult) return;
    if (!certifiedBy.trim()) {
      alert('Enter the name of the person certifying this report.');
      return;
    }
    try {
      const payload = {
        companyId,
        checkType: 'HEALTH_AND_RECONCILIATION',
        status: validationResult.status,
        summary: validationResult.summary,
        certifiedBy,
        details: validationResult.checks
      };
      const res: any = await window.api.invoke('report:generate-certificate', payload);
      if (res && res.success) {
        alert(
          `Validation Certificate generated & registered.\nCertificate No: ${res.certificateNo}` +
            (res.status ? `\nStatus: ${res.status}` : '') +
            (res.status && res.status !== validationResult.status
              ? `\n(The checks were re-run when certifying; the recorded status is ${res.status}.)`
              : ''),
        );
        // Reload history list
        const histRes: any = await window.api.invoke('report:get-validation-history', { companyId });
        if (histRes && histRes.success) {
          setValidationHistory(histRes.history);
        }
      } else {
        alert(`Failed to save validation certificate: ${res?.error}`);
      }
    } catch (e: any) {
      alert(`Error generating certificate: ${e.message}`);
    }
  };

  // Print Validation Certificate
  const printCertificate = (cert: any) => {
    const printWindow = window.open('', '_blank');
    if (!printWindow) return;
    const checksRows = (cert.details || []).map((c: any) => `
      <tr>
        <td style="padding: 10px; border-bottom: 1px solid #ddd; font-weight: 600;">${c.name}</td>
        <td style="padding: 10px; border-bottom: 1px solid #ddd; color: #666; font-size: 12px;">${c.description}</td>
        <td style="padding: 10px; border-bottom: 1px solid #ddd;">
          <span style="font-weight: 700; font-size: 11px; padding: 3px 8px; border-radius: 4px; background: ${c.status === 'PASS' ? '#d4edda' : '#f8d7da'}; color: ${c.status === 'PASS' ? '#155724' : '#721c24'}">${c.status}</span>
        </td>
        <td style="padding: 10px; border-bottom: 1px solid #ddd; font-size: 12px;">${c.details}</td>
      </tr>
    `).join('');

    printWindow.document.write(`
      <html>
        <head>
          <title>DIAMO ERP - Digital Validation Certificate</title>
          <style>
            body { font-family: 'Segoe UI', system-ui, sans-serif; padding: 40px; color: #333; }
            .header { text-align: center; border-bottom: 3px double #1a365d; padding-bottom: 20px; margin-bottom: 30px; }
            .cert-box { border: 2px solid #1a365d; padding: 30px; border-radius: 8px; }
            h1 { color: #1a365d; margin: 0; font-size: 24px; }
            table { width: 100%; border-collapse: collapse; margin-top: 20px; }
            th { background: #f4f6f9; padding: 10px; text-align: left; border-bottom: 2px solid #ddd; }
            .signature { margin-top: 40px; display: flex; justify-content: space-between; border-top: 1px solid #eee; padding-top: 20px; }
          </style>
        </head>
        <body onload="window.print()">
          <div class="cert-box">
            <div class="header">
              <h1>DIAMO ERP</h1>
              <div style="font-size: 12px; text-transform: uppercase; letter-spacing: 1px; color: #666; margin-top: 4px;">Official Digital Validation Report & Certificate</div>
            </div>
            
            <div style="margin-bottom: 20px;">
              <p><strong>Certificate No:</strong> ${cert.certificateNo}</p>
              <p><strong>Validation Date:</strong> ${new Date(cert.validationDate).toLocaleString('en-IN')}</p>
              <p><strong>Status:</strong> <span style="font-weight:700; color: ${cert.status === 'PASS' ? '#27ae60' : '#c0392b'}">${cert.status}</span></p>
              <p><strong>Summary:</strong> ${cert.summary}</p>
            </div>

            <h3>Audit Check Results</h3>
            <table>
              <thead>
                <tr>
                  <th>Check Name</th>
                  <th>Objective</th>
                  <th>Status</th>
                  <th>Audit Finding Details</th>
                </tr>
              </thead>
              <tbody>
                ${checksRows}
              </tbody>
            </table>

            <div class="signature">
              <div>
                <p><strong>System Identification</strong></p>
                <p style="font-size:12px; color:#888;">DIAMO ERP Validation Engine v1.0</p>
              </div>
              <div style="text-align: right;">
                <p><strong>Certified & Signed By:</strong></p>
                <p><u>${cert.certifiedBy}</u></p>
              </div>
            </div>
          </div>
        </body>
      </html>
    `);
    printWindow.document.close();
  };

  // Trigger Schedule Now (writes the real file and records it in this company's archives)
  const triggerScheduleNow = async (s: any) => {
    if (!companyId || !activeCompany) {
      alert('Error: No active company selected.');
      return;
    }
    try {
      const res = await runReportExport(s, activeCompany, companyId, 'Manual Force Run');
      if (res.success) {
        setArchives(readStoredList(reportArchivesKey(companyId)));
        alert(`Report "${s.name}" (${s.format}) saved${res.filePath ? ` to:\n${res.filePath}` : ` in ${s.destinationFolder}`}`);
      } else {
        alert(`Failed to export report: ${res.error || 'Unknown error'}`);
      }
    } catch (err: any) {
      alert(`Error writing report file to disk: ${err.message}`);
    }
  };



  // Styles
  const cardStyle: React.CSSProperties = {
    background: 'var(--color-surface)',
    border: '1px solid var(--color-border)',
    borderRadius: '8px',
    padding: '20px',
    boxShadow: 'var(--shadow-sm)',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px'
  };

  const activeTabStyle = (tab: IntelligenceTab): React.CSSProperties => ({
    padding: '10px 16px',
    fontSize: '13px',
    fontWeight: 600,
    background: activeTab === tab ? 'var(--color-primary)' : 'transparent',
    color: activeTab === tab ? '#ffffff' : 'var(--color-text-secondary)',
    border: 'none',
    borderRadius: '6px 6px 0 0',
    cursor: 'pointer',
    outline: 'none',
    transition: 'all var(--transition-fast)'
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 'var(--spacing-lg)' }}>
      {/* Header */}
      <div>
        <h2 style={{ fontSize: '20px', fontWeight: 700 }}>Report Intelligence & Automation</h2>
        <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
          Pin favorite views, parse natural language queries, and schedule automated report exports directly on your machine.
        </p>
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', borderBottom: '1px solid var(--color-border)', gap: '8px' }}>
        <button style={activeTabStyle('SEARCH_LIBRARY')} onClick={() => setActiveTab('SEARCH_LIBRARY')}>
          Library & Pinboard
        </button>
        <button style={activeTabStyle('AUTOMATION')} onClick={() => setActiveTab('AUTOMATION')}>
          Automation Schedules
        </button>
        <button style={activeTabStyle('ARCHIVES')} onClick={() => setActiveTab('ARCHIVES')}>
          Generated Archives
        </button>
        <button style={activeTabStyle('AUDIT')} onClick={() => setActiveTab('AUDIT')}>
          Reconciliation & Auditing
        </button>
      </div>

      {/* Tab Contents */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {activeTab === 'SEARCH_LIBRARY' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
            
            {/* Search Input Box */}
            <div style={cardStyle}>
              <h3 style={{ fontSize: '15px', fontWeight: 700 }}>Smart Search Parser</h3>
              <div style={{ display: 'flex', position: 'relative', width: '100%' }}>
                <Search size={16} style={{ position: 'absolute', left: '12px', top: '11px', color: 'var(--color-text-secondary)', zIndex: 10 }} />
                <input
                  type="text"
                  placeholder="Type queries like 'debtors over 50k', 'GST outputs', 'net margin'..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '8px 12px 8px 36px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-surface)',
                    fontSize: '13px',
                    outline: 'none',
                    height: '38px',
                    boxSizing: 'border-box'
                  }}
                />
              </div>
              {searchSuggestion && (
                <div style={{ background: 'var(--color-primary-light)', padding: '10px 16px', borderRadius: '6px', fontSize: '13px', color: 'var(--color-primary)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>💡 <strong>Query parsed:</strong> {searchSuggestion.text}</span>
                  <Button variant="primary" onClick={() => navigate(searchSuggestion.path)} style={{ display: 'flex', alignItems: 'center', gap: '4px', padding: '6px 12px', fontSize: '12px' }}>
                    Go to Report <ArrowRight size={14} />
                  </Button>
                </div>
              )}
            </div>

            {/* Pinned Favorites */}
            {favorites.length > 0 && (
              <div style={cardStyle}>
                <h3 style={{ fontSize: '15px', fontWeight: 700, color: '#e67e22', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Star size={18} fill="#e67e22" /> Pinned Favorites
                </h3>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '12px' }}>
                  {ALL_REPORTS.filter(r => favorites.includes(r.path)).map((r) => (
                    <div key={r.path} style={{ border: '1px solid var(--color-border)', padding: '12px', borderRadius: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', background: 'rgba(230, 126, 34, 0.03)' }}>
                      <div>
                        <div style={{ fontWeight: 600, fontSize: '13px' }}>{r.name}</div>
                        <span style={{ fontSize: '10px', background: 'var(--color-border)', padding: '2px 6px', borderRadius: '4px', display: 'inline-block', marginTop: '6px' }}>{r.category}</span>
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <Button variant="ghost" onClick={() => navigate(r.path)} style={{ padding: '6px' }} title="Open Report">
                          <Play size={14} style={{ color: 'var(--color-primary)' }} />
                        </Button>
                        <Button variant="ghost" onClick={() => toggleFavorite(r.path)} style={{ padding: '6px' }} title="Unpin">
                          <Star size={14} fill="#e67e22" style={{ color: '#e67e22' }} />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Library Grid */}
            <div style={cardStyle}>
              <h3 style={{ fontSize: '15px', fontWeight: 700 }}>Diamo ERP Report Index</h3>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '16px' }}>
                {(searchResults.length > 0 ? searchResults : ALL_REPORTS).map((r) => {
                  const isPinned = favorites.includes(r.path);
                  return (
                    <div key={r.path} style={{ border: '1px solid var(--color-border)', padding: '16px', borderRadius: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div style={{ flex: 1, paddingRight: '12px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span style={{ fontWeight: 700, fontSize: '14px' }}>{r.name}</span>
                          <span style={{ fontSize: '10px', background: 'var(--color-border)', padding: '2px 6px', borderRadius: '4px' }}>{r.category}</span>
                        </div>
                        <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>{r.desc}</p>
                      </div>
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <Button variant="ghost" onClick={() => toggleFavorite(r.path)} style={{ padding: '8px' }}>
                          <Star size={16} fill={isPinned ? '#e67e22' : 'none'} style={{ color: isPinned ? '#e67e22' : 'var(--color-text-secondary)' }} />
                        </Button>
                        <Button variant="primary" onClick={() => navigate(r.path)} style={{ padding: '8px 12px', fontSize: '12px' }}>
                          Open
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

          </div>
        )}

        {activeTab === 'AUTOMATION' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
            
            {/* Create Schedule Card */}
            <div style={cardStyle}>
              <h3 style={{ fontSize: '15px', fontWeight: 700 }}><Plus size={18} style={{ display: 'inline-block', marginRight: '6px' }} /> Create Automated Report export</h3>
              <div style={{ display: 'grid', gridTemplateColumns: '2fr 2.5fr 1.2fr 1.2fr auto', gap: '12px', alignItems: 'flex-end' }}>
                <div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>Select Report</span>
                  <select
                    value={newSched.reportPath}
                    onChange={(e) => setNewSched({ ...newSched, reportPath: e.target.value })}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', fontSize: '13px', outline: 'none' }}
                  >
                    {ALL_REPORTS.filter(r => SCHEDULABLE_REPORT_PATHS.includes(r.path)).map(r => (
                      <option key={r.path} value={r.path}>{r.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>Destination Folder Path</span>
                  <Input placeholder="Documents/DIAMO_Auto_Exports" value={newSched.destinationFolder} onChange={(e) => setNewSched({ ...newSched, destinationFolder: e.target.value })} />
                </div>
                <div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>Frequency</span>
                  <select
                    value={newSched.frequency}
                    onChange={(e) => setNewSched({ ...newSched, frequency: e.target.value })}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', fontSize: '13px', outline: 'none' }}
                  >
                    <option value="Daily">Daily</option>
                    <option value="Weekly">Weekly</option>
                    <option value="Monthly">Monthly</option>
                    <option value="Quarterly">Quarterly</option>
                  </select>
                </div>
                <div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>Format</span>
                  <select
                    value={newSched.format}
                    onChange={(e) => setNewSched({ ...newSched, format: e.target.value })}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', fontSize: '13px', outline: 'none' }}
                  >
                    {SCHEDULE_FORMATS.map(f => (
                      <option key={f} value={f}>{f === 'XLSX' ? 'Excel (XLSX)' : f}</option>
                    ))}
                  </select>
                </div>
                <Button variant="primary" onClick={addSchedule} style={{ padding: '10px 24px', height: '37px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  Add
                </Button>
              </div>
            </div>

            {/* Schedules list */}
            <div style={cardStyle}>
              <h3 style={{ fontSize: '15px', fontWeight: 700 }}><Calendar size={18} style={{ display: 'inline-block', marginRight: '6px' }} /> Active local export schedules</h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {schedules.length === 0 && (
                  <div style={{ textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: '13px', padding: '16px' }}>
                    No schedules yet. Schedules run only while the app is open, for the company they were created in.
                  </div>
                )}
                {schedules.map((s) => (
                  <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 16px', border: '1px solid var(--color-border)', borderRadius: '6px' }}>
                    <div style={{ display: 'flex', gap: '20px', alignItems: 'center' }}>
                      <div style={{ width: '32px', height: '32px', borderRadius: '50%', background: 'rgba(37, 99, 235, 0.12)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <Folder size={16} style={{ color: '#2563eb' }} />
                      </div>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: '14px' }}>{s.name}</div>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>Export Folder: {s.destinationFolder} | Frequency: {s.frequency} | Format: {s.format}{s.lastTriggered ? ` | Last run: ${s.lastTriggered}` : ''}</div>
                        {s.lastError && (
                          <div style={{ fontSize: '11px', color: 'var(--color-error)', marginTop: '2px' }}>Last automatic run failed: {s.lastError}</div>
                        )}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                      <span style={{ fontSize: '11px', background: '#e8f8f5', color: '#1abc9c', padding: '2px 8px', borderRadius: '4px', fontWeight: 600 }}>{s.status}</span>
                      <Button variant="ghost" onClick={() => triggerScheduleNow(s)} style={{ display: 'flex', alignItems: 'center', gap: '4px', padding: '6px 10px', fontSize: '12px', color: 'var(--color-primary)' }}>
                        Trigger Now
                      </Button>
                      <Button variant="ghost" onClick={() => deleteSchedule(s.id)} style={{ padding: '6px' }}>
                        <Trash2 size={16} style={{ color: 'var(--color-error)' }} />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

          </div>
        )}

        {activeTab === 'ARCHIVES' && (
          <div style={cardStyle}>
            <h3 style={{ fontSize: '15px', fontWeight: 700 }}><Archive size={18} style={{ display: 'inline-block', marginRight: '6px' }} /> Local version archives</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {archives.length === 0 && (
                <div style={{ textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: '13px', padding: '16px' }}>
                  No exported reports yet for this company.
                </div>
              )}
              {[...archives].sort((a, b) => {
                const parseDate = (dStr: string) => {
                  try {
                    const cleanStr = dStr.replace(/,/g, '').trim();
                    const parts = cleanStr.split(' ')[0].split('/');
                    if (parts.length === 3) {
                      return new Date(parseInt(parts[2]), parseInt(parts[1]) - 1, parseInt(parts[0])).getTime();
                    }
                  } catch (e) {}
                  const parsed = Date.parse(dStr);
                  return isNaN(parsed) ? 0 : parsed;
                };
                const timeA = a.timestamp || parseDate(a.date);
                const timeB = b.timestamp || parseDate(b.date);
                return timeB - timeA;
              }).map((a, idx) => (
                <div key={idx} style={{ padding: '14px', border: '1px solid var(--color-border)', borderRadius: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '14px', fontWeight: 700 }}>{a.name}</span>
                      <span style={{ fontSize: '11px', background: 'var(--color-border)', padding: '2px 6px', borderRadius: '4px', fontWeight: 600 }}>{a.version}</span>
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                      Generated: {a.date} | Trigger: {a.trigger} | Filters: {a.params}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Button variant="ghost" onClick={() => openArchiveFile(a)} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                      <FileText size={14} /> Open Version
                    </Button>
                    <Button variant="ghost" onClick={() => deleteArchiveEntry(a.id)} style={{ padding: '6px' }}>
                      <Trash2 size={16} style={{ color: 'var(--color-error)' }} />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeTab === 'AUDIT' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
            
            {/* Health check / validation matrix */}
            <div style={cardStyle}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <h3 style={{ fontSize: '15px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <ShieldCheck size={18} style={{ color: 'var(--color-primary)' }} /> Automated Health Diagnostics
                  </h3>
                  <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                    Verify system variance, cash books, stock valuation, and double-entry consistency equations.
                  </p>
                </div>
                <Button 
                  variant="primary" 
                  disabled={validating}
                  onClick={runHealthDiagnostics}
                  style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 16px', fontSize: '12px' }}
                >
                  <RefreshCw size={14} className={validating ? 'spin-anim' : ''} /> {validating ? 'Verifying ledgers...' : 'Run Health Checks'}
                </Button>
              </div>

              {validationResult && (
                <div style={{ marginTop: '20px', borderTop: '1px solid var(--color-border)', paddingTop: '20px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '14px', borderRadius: '6px', background: validationResult.status === 'PASS' ? 'rgba(46, 204, 113, 0.1)' : 'rgba(231, 76, 60, 0.1)', marginBottom: '20px' }}>
                    {validationResult.status === 'PASS' ? (
                      <CheckCircle size={22} style={{ color: '#2ecc71' }} />
                    ) : (
                      <AlertTriangle size={22} style={{ color: '#e74c3c' }} />
                    )}
                    <div>
                      <div style={{ fontWeight: 700, fontSize: '14px', color: validationResult.status === 'PASS' ? '#27ae60' : '#c0392b' }}>
                        System Diagnostics Result: {validationResult.status}
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                        {validationResult.summary}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {validationResult.checks.map((c: any, i: number) => (
                      <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px', border: '1px solid var(--color-border)', borderRadius: '6px' }}>
                        <div>
                          <div style={{ fontWeight: 600, fontSize: '13px' }}>{c.name}</div>
                          <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>{c.description}</div>
                          <div style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-primary)', marginTop: '6px' }}>Audit: {c.details}</div>
                        </div>
                        <span style={{
                          fontSize: '11px',
                          fontWeight: 700,
                          padding: '3px 8px',
                          borderRadius: '4px',
                          background: c.status === 'PASS' ? '#e8f8f5' : (c.status === 'WARNING' ? '#fef9e7' : '#fadbd8'),
                          color: c.status === 'PASS' ? '#1abc9c' : (c.status === 'WARNING' ? '#f1c40f' : '#e74c3c')
                        }}>{c.status}</span>
                      </div>
                    ))}
                  </div>

                  {/* Certify Form */}
                  <div style={{ marginTop: '20px', background: 'var(--color-bg-light)', padding: '14px', borderRadius: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', border: '1px solid var(--color-border)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                      <span style={{ fontSize: '13px', fontWeight: 600 }}>Certified By:</span>
                      <input 
                        type="text" 
                        placeholder="Name of the certifying person" value={certifiedBy} 
                        onChange={(e) => setCertifiedBy(e.target.value)} 
                        style={{ border: '1px solid var(--color-border)', padding: '6px 12px', fontSize: '12px', borderRadius: '4px', outline: 'none', background: 'var(--color-surface)', color: 'var(--color-text-primary)' }}
                      />
                    </div>
                    <Button variant="primary" onClick={signAndCertify} style={{ padding: '6px 16px', fontSize: '12px' }}>
                      Sign & Register Certificate
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {/* Digital certificates list */}
            <div style={cardStyle}>
              <h3 style={{ fontSize: '15px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '6px' }}>
                <FileText size={18} style={{ color: 'var(--color-primary)' }} /> Registered Validation Certificates
              </h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '12px' }}>
                {validationHistory.length === 0 ? (
                  <div style={{ textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: '13px', padding: '20px' }}>
                    No digital certificates generated yet. Run diagnostic checks to certify ledger balances.
                  </div>
                ) : (
                  validationHistory.map((h, i) => (
                    <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '14px', border: '1px solid var(--color-border)', borderRadius: '6px' }}>
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span style={{ fontSize: '14px', fontWeight: 700 }}>{h.certificateNo}</span>
                          <span style={{
                            fontSize: '10px',
                            fontWeight: 700,
                            padding: '2px 6px',
                            borderRadius: '4px',
                            background: h.status === 'PASS' ? '#e8f8f5' : '#fadbd8',
                            color: h.status === 'PASS' ? '#1abc9c' : '#e74c3c'
                          }}>{h.status}</span>
                        </div>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                          Certified By: {h.certifiedBy} | Date: {new Date(h.validationDate).toLocaleString('en-IN')}
                        </div>
                        <div style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-primary)', marginTop: '4px' }}>
                          Summary: {h.summary}
                        </div>
                      </div>
                      <Button variant="ghost" onClick={() => printCertificate(h)} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                        <Printer size={14} /> Print Certificate
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </div>

          </div>
        )}
      </div>
    </div>
  );
};
