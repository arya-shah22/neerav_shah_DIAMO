// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Loan Management Page (Professional Edition)
// ═══════════════════════════════════════════════════════════════

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useIpc } from '../../hooks/useIpc';
import { useActiveCompany } from '../../hooks/useActiveCompany';
import { useCompanyStore } from '../../state/company-store';
import { Button, Input, Select, useToast } from '../../components/ui';
import { DataGrid, Column } from '../../components/ui/DataGrid';
import { Trash2, Briefcase, FileText, Printer, Wallet } from 'lucide-react';
import { IAccount } from '../account/account.types';
import { PrintTemplate } from '../../components/ui/PrintTemplate';
import { localDateInput } from '../../../shared/utils/formatters';

export const LoanPage: React.FC = () => {
  const { showToast } = useToast();
  const { companyId } = useActiveCompany();
  const activeFinancialYear = useCompanyStore((s) => s.activeFinancialYear);

  // Print Template State
  const [printData, setPrintData] = useState<any | null>(null);
  const [printConfig, setPrintConfig] = useState<any>(null);
  const { invoke: getTemplateConfig } = useIpc<any>('print:get-template-config');

  const handlePrintClick = async (row: any) => {
    if (!companyId) return;
    const res = await getTemplateConfig({ companyId, voucherType: 'LOAN_VOUCHER' });
    if (res.success && res.data) {
      setPrintConfig(res.data);
    }
    setPrintData(row);
  };

  // IPC Hooks
  const { invoke: fetchAccounts } = useIpc<IAccount[]>('account:list');
  const { data: loans, loading, invoke: refreshLoans } = useIpc<any[]>('loan:list');
  const { invoke: createLoan } = useIpc('loan:create');
  const { invoke: repayLoan } = useIpc('loan:repay');
  const { invoke: writeOffLoan } = useIpc('loan:write-off');
  const { invoke: deleteLoan } = useIpc('loan:delete');
  const { invoke: generatePdf } = useIpc<{ pdfBase64: string }>('loan:pdf');
  const { invoke: getBalance } = useIpc<number>('cashbank:balance');
  const { invoke: fetchPreviewNo } = useIpc<string>('loan:preview-number');

  // Page level lists
  const [parties, setParties] = useState<IAccount[]>([]);
  const [billNumber, setBillNumber] = useState('');
  const [isManualBillNumber, setIsManualBillNumber] = useState(false);
  const [previewVoucherNo, setPreviewVoucherNo] = useState('');
  const [cashBankAccounts, setCashBankAccounts] = useState<IAccount[]>([]);
  const [onHandCash, setOnHandCash] = useState<number>(0);
  const [cashUsdMoney, setCashUsdMoney] = useState<number>(0);
  const [bankMoney, setBankMoney] = useState<number>(0);
  const [bankUsdMoney, setBankUsdMoney] = useState<number>(0);

  const { invoke: getAllConfigs } = useIpc<any>('stock:get-all-configs');
  const [showMonthFilter, setShowMonthFilter] = useState(false);
  const [selectedMonth, setSelectedMonth] = useState('ALL');

  useEffect(() => {
    if (!companyId || !activeFinancialYear?.id) return;
    getAllConfigs({ companyId, financialYearId: activeFinancialYear.id }).then((res) => {
      if (res.success && Array.isArray(res.data)) {
        const config = res.data.find((c: any) => c.voucherType === 'LOAN_VOUCHER');
        if (config?.includeMonth) {
          setShowMonthFilter(true);
        } else {
          setShowMonthFilter(false);
        }
      }
    });
  }, [companyId, activeFinancialYear?.id, getAllConfigs]);

  const filteredLoans = useMemo(() => {
    if (!loans) return [];
    return loans.filter((l) => {
      if (showMonthFilter && selectedMonth !== 'ALL') {
        const dateObj = new Date(l.loanDate || l.createdAt);
        if (!isNaN(dateObj.getTime())) {
          if (String(dateObj.getMonth()) !== selectedMonth) return false;
        }
      }
      return true;
    });
  }, [loans, showMonthFilter, selectedMonth]);

  // Form states (Create Loan)
  const [partyId, setPartyId] = useState<string>('');
  const [cashBankAccountId, setCashBankAccountId] = useState<string>('');
  const [loanType, setLoanType] = useState<string>('GIVEN');
  const [transactionCurrency, setTransactionCurrency] = useState<'INR' | 'USD'>('INR');
  const [exchangeRate, setExchangeRate] = useState<number>(0); // 0 = not entered (no made-up default rate)
  const [principalAmount, setPrincipalAmount] = useState<number>(0);
  const [interestRate, setInterestRate] = useState<number>(0);
  const [interestType, setInterestType] = useState<string>('SIMPLE');
  const [compoundingFrequency, setCompoundingFrequency] = useState<string>('MONTHLY');
  const [durationMonths, setDurationMonths] = useState<number>(12);
  const [loanDate, setLoanDate] = useState<string>(localDateInput());
  const [narration, setNarration] = useState<string>('');

  // Repayment Modal states
  const [selectedLoan, setSelectedLoan] = useState<any | null>(null);
  const [repayAmount, setRepayAmount] = useState<number>(0);
  const [repayCashBankAccountId, setRepayCashBankAccountId] = useState<string>('');
  const [repayDate, setRepayDate] = useState<string>(localDateInput());
  const [repayNarration, setRepayNarration] = useState<string>('');

  // Write-Off Modal states
  const [writeOffModalOpen, setWriteOffModalOpen] = useState<boolean>(false);
  const [writeOffAmount, setWriteOffAmount] = useState<number>(0);
  const [writeOffAccountId, setWriteOffAccountId] = useState<string>('');
  const [writeOffDate, setWriteOffDate] = useState<string>(localDateInput());
  const [writeOffNarration, setWriteOffNarration] = useState<string>('');

  // Real-time calculation states
  const [previewInterest, setPreviewInterest] = useState<number>(0);
  const [previewRepayable, setPreviewRepayable] = useState<number>(0);

  // Load dependency data
  const loadData = useCallback(async () => {
    if (!companyId) return;
    await refreshLoans({ companyId });

    // Fetch and sum all Accounts (Cash INR, Cash USD, Bank INR, Bank USD)
    const accsRes = await fetchAccounts({ companyId });
    if (accsRes.success) {
      const allAccs = accsRes.data || [];
      const cb = allAccs.filter((a: IAccount) => {
        const groupName = (a as any).accountGroup?.groupName?.toLowerCase() || '';
        const name = a.accountName.toLowerCase();
        return groupName.includes('cash') || groupName.includes('bank') || name.includes('cash') || name.includes('bank');
      });
      setCashBankAccounts(cb);
      setParties(allAccs);

      const cashAccs = cb.filter((a: IAccount) => {
        const groupName = (a as any).accountGroup?.groupName?.toLowerCase() || '';
        const name = a.accountName.toLowerCase();
        return groupName.includes('cash') || name.includes('cash');
      });
      let cashInrSum = 0;
      let cashUsdSum = 0;
      for (const cAcc of cashAccs) {
        const res = await getBalance({ companyId, cashBankAccountId: cAcc.id });
        if (res.success) {
          const isUsd = cAcc.accountName.toLowerCase().includes('usd');
          if (isUsd) cashUsdSum += Number(res.data) || 0;
          else cashInrSum += Number(res.data) || 0;
        }
      }
      setOnHandCash(cashInrSum);
      setCashUsdMoney(cashUsdSum);

      const bankAccs = cb.filter((a: IAccount) => {
        const groupName = (a as any).accountGroup?.groupName?.toLowerCase() || '';
        const name = a.accountName.toLowerCase();
        return groupName.includes('bank') || name.includes('bank');
      });

      let bankInrSum = 0;
      let bankUsdSum = 0;
      for (const bAcc of bankAccs) {
        const res = await getBalance({ companyId, cashBankAccountId: bAcc.id });
        if (res.success) {
          const isUsd = bAcc.accountName.toLowerCase().includes('usd');
          if (isUsd) bankUsdSum += Number(res.data) || 0;
          else bankInrSum += Number(res.data) || 0;
        }
      }
      setBankMoney(bankInrSum);
      setBankUsdMoney(bankUsdSum);
    }
  }, [companyId, refreshLoans, fetchAccounts, getBalance]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (!companyId) return;
    if (activeFinancialYear) {
      fetchPreviewNo({ companyId, financialYearId: activeFinancialYear.id }).then((res) => {
        if (res.success && res.data) {
          setPreviewVoucherNo(res.data);
          setBillNumber(res.data);
        }
      });
    }
  }, [companyId, activeFinancialYear, fetchPreviewNo]);

  // Real-time preview calculation
  useEffect(() => {
    const t = durationMonths / 12;
    let interest = 0;

    if (interestType === 'SIMPLE') {
      interest = (principalAmount * interestRate * t) / 100;
    } else {
      let n = 1;
      if (compoundingFrequency === 'MONTHLY') n = 12;
      else if (compoundingFrequency === 'QUARTERLY') n = 4;

      const r = interestRate / 100;
      const amount = principalAmount * Math.pow(1 + r / n, n * t);
      interest = amount - principalAmount;
    }

    interest = Math.round(interest * 100) / 100;
    setPreviewInterest(interest);
    setPreviewRepayable(principalAmount + interest);
  }, [principalAmount, interestRate, interestType, compoundingFrequency, durationMonths]);

  const currencyOptions = useMemo(() => [
    { value: 'INR', label: 'INR (₹)' },
    { value: 'USD', label: 'USD ($)' },
  ], []);

  const handleCurrencyChange = (newCurr: 'INR' | 'USD') => {
    if (newCurr === transactionCurrency) return;
    const rate = exchangeRate;
    if (newCurr === 'INR' && transactionCurrency === 'USD') {
      if (principalAmount > 0 && rate > 0) setPrincipalAmount(Number((principalAmount * rate).toFixed(2)));
    } else if (newCurr === 'USD' && transactionCurrency === 'INR') {
      if (principalAmount > 0 && rate > 0) setPrincipalAmount(Number((principalAmount / rate).toFixed(2)));
    }
    setTransactionCurrency(newCurr);

    // Auto handoff asset account based on selected currency
    if (newCurr === 'USD') {
      const usdAcc = cashBankAccounts.find(a => a.accountName.toLowerCase().includes('usd'));
      if (usdAcc) setCashBankAccountId(String(usdAcc.id));
    } else {
      const inrAcc = cashBankAccounts.find(a => !a.accountName.toLowerCase().includes('usd'));
      if (inrAcc) setCashBankAccountId(String(inrAcc.id));
    }
  };

  const loanTypeOptions = useMemo(() => [
    { value: 'GIVEN', label: 'Loan Given (Receivable)' },
    { value: 'TAKEN', label: 'Loan Taken (Payable)' },
  ], []);

  const interestTypeOptions = useMemo(() => [
    { value: 'SIMPLE', label: 'Simple Interest' },
    { value: 'COMPOUND', label: 'Compound Interest' },
  ], []);

  const frequencyOptions = useMemo(() => [
    { value: 'MONTHLY', label: 'Monthly' },
    { value: 'QUARTERLY', label: 'Quarterly' },
    { value: 'YEARLY', label: 'Yearly' },
  ], []);

  const partyOptions = useMemo(() =>
    parties.map((p) => ({ value: String(p.id), label: `${p.accountName} (${(p as any).accountGroup?.groupName || ''})` })),
    [parties]
  );

  const cashBankOptions = useMemo(() =>
    cashBankAccounts.map((c) => ({ value: String(c.id), label: c.accountName })),
    [cashBankAccounts]
  );

  // Save Loan
  const handleSaveLoan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!companyId) {
      showToast('Error: Company not set', 'error');
      return;
    }

    if (!partyId || !cashBankAccountId || principalAmount <= 0 || interestRate < 0) {
      showToast('Please fill all required fields correctly', 'warning');
      return;
    }

    const availableLimit = transactionCurrency === 'USD' ? cashUsdMoney : onHandCash;
    const currSymbol = transactionCurrency === 'USD' ? '$' : '₹';

    if (loanType === 'GIVEN' && principalAmount > availableLimit) {
      showToast(`Warning: Principal exceeds available on-hand cash (Available: ${currSymbol}${availableLimit.toLocaleString(transactionCurrency === 'USD' ? 'en-US' : 'en-IN')})`, 'error');
      return;
    }

    const res = await createLoan({
      companyId,
      financialYearId: activeFinancialYear?.id,
      partyId: Number(partyId),
      cashBankAccountId: Number(cashBankAccountId),
      loanType,
      transactionCurrency,
      exchangeRate: transactionCurrency === 'USD' ? exchangeRate : 1.0,
      principalAmountAlt: transactionCurrency === 'USD' ? Number((principalAmount * exchangeRate).toFixed(2)) : principalAmount,
      isManualBillNumber,
      billNumber: isManualBillNumber ? billNumber : previewVoucherNo,
      principalAmount,
      interestRate,
      interestType,
      compoundingFrequency: interestType === 'COMPOUND' ? compoundingFrequency : null,
      durationMonths,
      loanDate,
      narration
    });

    if (res.success) {
      showToast('Loan saved successfully', 'success');
      setPrincipalAmount(0);
      setInterestRate(0);
      setNarration('');
      loadData();
    } else {
      showToast(res.error || 'Failed to save loan', 'error');
    }
  };

  // Record Repayment
  const handleRepayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedLoan || repayAmount <= 0 || !repayCashBankAccountId) {
      showToast('Please enter repayment details', 'warning');
      return;
    }

    const res = await repayLoan({
      companyId,
      loanId: selectedLoan.id,
      amount: repayAmount,
      cashBankAccountId: Number(repayCashBankAccountId),
      paymentDate: repayDate,
      narration: repayNarration
    });

    if (res.success) {
      showToast('Repayment recorded successfully', 'success');
      setSelectedLoan(null);
      setRepayAmount(0);
      setRepayNarration('');
      loadData();
    } else {
      showToast(res.error || 'Failed to record repayment', 'error');
    }
  };

  // Record Write-Off / Bad Debt
  const handleWriteOff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedLoan || writeOffAmount <= 0 || !writeOffAccountId) {
      showToast('Please enter write-off details', 'warning');
      return;
    }

    const res = await writeOffLoan({
      companyId,
      loanId: selectedLoan.id,
      amount: writeOffAmount,
      writeOffAccountId: Number(writeOffAccountId),
      writeOffDate: writeOffDate,
      narration: writeOffNarration
    });

    if (res.success) {
      showToast('Write-off recorded successfully', 'success');
      setSelectedLoan(null);
      setWriteOffModalOpen(false);
      setWriteOffAmount(0);
      setWriteOffNarration('');
      loadData();
    } else {
      showToast(res.error || 'Failed to record write-off', 'error');
    }
  };

  // Delete Loan
  const handleDeleteLoan = async (id: number) => {
    if (!confirm('Are you sure you want to delete this loan? This will reverse all ledger entries.')) return;
    const res = await deleteLoan({ id, companyId });
    if (res.success) {
      showToast('Loan deleted successfully', 'success');
      loadData();
    } else {
      showToast(res.error || 'Failed to delete loan', 'error');
    }
  };

  // Export Statement PDF
  const handleExportPdf = async () => {
    if (!companyId) return;
    const res = await generatePdf({ companyId });
    if (res.success && res.data?.pdfBase64) {
      const linkSource = `data:application/pdf;base64,${res.data.pdfBase64}`;
      const downloadLink = document.createElement("a");
      downloadLink.href = linkSource;
      downloadLink.download = `Loan_Statement_${localDateInput()}.pdf`;
      downloadLink.click();
      showToast('Statement PDF exported successfully', 'success');
    } else {
      showToast(res.error || 'Failed to export PDF statement', 'error');
    }
  };

  const selectedCashBankAcc = cashBankAccounts.find((a: any) => String(a.id) === cashBankAccountId);
  const isCashLoan = !!selectedCashBankAcc && String(selectedCashBankAcc.accountName || '').toLowerCase().includes('cash');
  const isOverLimit = loanType === 'GIVEN' && principalAmount > onHandCash;

  // DataGrid columns definition
  const columns: Column<any>[] = useMemo(() => [
    { key: 'voucherNumber', header: 'Voucher No', width: '130px' },
    { key: 'loanType', header: 'Type', width: '90px', render: (row) => (
      <span style={{
        padding: '2px 8px',
        borderRadius: '4px',
        fontSize: '11px',
        fontWeight: 600,
        background: row.loanType === 'GIVEN' ? 'rgba(59, 130, 246, 0.1)' : 'rgba(249, 115, 22, 0.1)',
        color: row.loanType === 'GIVEN' ? 'var(--color-primary)' : 'var(--color-warning)'
      }}>
        {row.loanType}
      </span>
    )},
    { key: 'party.accountName', header: 'Party', width: '160px', render: (row) => row.party?.accountName || '—' },
    { key: 'principalAmount', header: 'Principal', width: '120px', align: 'right', render: (row) => `${row.transactionCurrency === 'USD' ? '$' : '₹'} ${Number(row.principalAmount).toLocaleString(row.transactionCurrency === 'USD' ? 'en-US' : 'en-IN', { minimumFractionDigits: 2 })}` },
    { key: 'interestRate', header: 'Rate', width: '70px', align: 'right', render: (row) => `${row.interestRate}%` },
    { key: 'totalInterest', header: 'Interest', width: '110px', align: 'right', render: (row) => `${row.transactionCurrency === 'USD' ? '$' : '₹'} ${Number(row.totalInterest).toLocaleString(row.transactionCurrency === 'USD' ? 'en-US' : 'en-IN', { minimumFractionDigits: 2 })}` },
    { key: 'balanceRemaining', header: 'Balance', width: '120px', align: 'right', render: (row) => `${row.transactionCurrency === 'USD' ? '$' : '₹'} ${Number(row.balanceRemaining).toLocaleString(row.transactionCurrency === 'USD' ? 'en-US' : 'en-IN', { minimumFractionDigits: 2 })}` },
    { key: 'status', header: 'Status', width: '90px', render: (row) => (
      <span style={{
        padding: '2px 8px',
        borderRadius: '4px',
        fontSize: '11px',
        fontWeight: 600,
        background: row.status === 'ACTIVE' ? 'rgba(34, 197, 94, 0.1)' : row.status === 'PARTIAL' ? 'rgba(234, 179, 8, 0.1)' : 'rgba(107, 114, 128, 0.1)',
        color: row.status === 'ACTIVE' ? 'var(--color-success)' : row.status === 'PARTIAL' ? 'var(--color-warning)' : 'var(--color-text-secondary)'
      }}>
        {row.status}
      </span>
    )},
    { key: 'actions', header: 'Actions', width: '220px', render: (row) => (
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
        <button
          onClick={() => handlePrintClick(row)}
          title="Print Loan Voucher"
          style={{
            background: 'transparent',
            border: 'none',
            color: 'var(--color-primary)',
            cursor: 'pointer',
            padding: '4px',
            borderRadius: '4px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}
        >
          <Printer size={16} />
        </button>
        {row.status !== 'CLOSED' && (
          <>
            <Button size="sm" variant="secondary" onClick={() => {
              setSelectedLoan(row);
              setRepayCashBankAccountId(String(row.cashBankAccountId));
            }}>
              Repay
            </Button>
            <Button size="sm" variant="ghost" onClick={() => {
              setSelectedLoan(row);
              setWriteOffAmount(Number(row.balanceRemaining));
              setWriteOffModalOpen(true);
            }} style={{ color: 'var(--color-danger)', borderColor: 'var(--color-danger)' }}>
              Write-off
            </Button>
          </>
        )}
        <button
          onClick={() => handleDeleteLoan(row.id)}
          title="Delete Loan Entry"
          style={{
            background: 'transparent',
            border: 'none',
            color: 'var(--color-danger)',
            cursor: 'pointer',
            padding: '4px',
            borderRadius: '4px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}
        >
          <Trash2 size={16} />
        </button>
      </div>
    )},
  ], []);

  return (
    <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '24px' }}>
      {/* Page Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div style={{
            background: 'var(--color-surface-hover)',
            padding: '10px',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
            color: 'var(--color-primary)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}>
            <Briefcase size={24} />
          </div>
          <div>
            <h1 style={{ fontSize: '20px', fontWeight: 700, margin: 0, color: 'var(--color-text)' }}>Loan Book</h1>
            <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '4px 0 0 0' }}>
              Manage and track Given & Taken loans with automated Simple and Compound interest calculations
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          {/* On-Hand Money (Cash INR) */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            background: 'var(--color-surface)',
            padding: '10px 16px',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
            boxShadow: 'var(--shadow-sm)'
          }}>
            <Wallet size={20} color="var(--color-primary)" />
            <div>
              <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                On-Hand (Cash - INR)
              </div>
              <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--color-primary)' }}>
                ₹ {onHandCash.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
              </div>
            </div>
          </div>

          {/* On-Hand Money (Cash USD) */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            background: 'var(--color-surface)',
            padding: '10px 16px',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
            boxShadow: 'var(--shadow-sm)'
          }}>
            <Wallet size={20} color="#10b981" />
            <div>
              <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                On-Hand (Cash - USD)
              </div>
              <div style={{ fontSize: '15px', fontWeight: 700, color: '#10b981' }}>
                $ {cashUsdMoney.toLocaleString('en-US', { minimumFractionDigits: 2 })}
              </div>
            </div>
          </div>

          {/* In Bank (INR) Balance */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            background: 'var(--color-surface)',
            padding: '10px 16px',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
            boxShadow: 'var(--shadow-sm)'
          }}>
            <Wallet size={20} color="var(--color-success)" />
            <div>
              <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                In Bank (INR)
              </div>
              <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--color-success)' }}>
                ₹ {bankMoney.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
              </div>
            </div>
          </div>

          {/* In Bank (USD) Balance */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            background: 'var(--color-surface)',
            padding: '10px 16px',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
            boxShadow: 'var(--shadow-sm)'
          }}>
            <Wallet size={20} color="#06b6d4" />
            <div>
              <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                In Bank (USD)
              </div>
              <div style={{ fontSize: '15px', fontWeight: 700, color: '#06b6d4' }}>
                $ {bankUsdMoney.toLocaleString('en-US', { minimumFractionDigits: 2 })}
              </div>
            </div>
          </div>

          <Button variant="secondary" onClick={handleExportPdf} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <FileText size={14} /> Export Statement
          </Button>
        </div>
      </div>

      <div style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '24px'
      }}>
        {/* Creation Form Panel */}
        <div style={{
          background: 'var(--color-surface)',
          border: '1px solid var(--color-border)',
          borderRadius: '8px',
          padding: '20px',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px'
        }}>
          <h2 style={{ fontSize: '15px', fontWeight: 700, margin: 0, color: 'var(--color-text)' }}>Create Loan Entry</h2>
          
          <form onSubmit={handleSaveLoan} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            {/* Bill Number Config Row */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '16px', background: 'var(--color-row-alt)', padding: '12px', borderRadius: 'var(--radius-md)' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>
                <input type="checkbox" checked={isManualBillNumber} onChange={(e) => setIsManualBillNumber(e.target.checked)} />
                Enter bill number manually
              </label>
              <div style={{ flex: 1, maxWidth: '300px' }}>
                <Input 
                  placeholder={previewVoucherNo || "Auto-Generated sequential number"} 
                  disabled={!isManualBillNumber} 
                  value={billNumber}
                  onChange={(e) => setBillNumber(e.target.value)}
                />
              </div>
            </div>

            {/* Form Fields Grid */}
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(4, 1fr)',
              gap: '16px',
              alignItems: 'end'
            }}>
              {/* 1. Currency */}
              <Select
                label="Currency"
                options={currencyOptions}
                value={transactionCurrency}
                onChange={(val) => handleCurrencyChange(val as 'INR' | 'USD')}
                required
              />

              {/* 2. Exchange Rate (if USD) */}
              {transactionCurrency === 'USD' && (
                <Input
                  type="number"
                  step="0.01"
                  label="Exchange Rate ($1 = ₹)"
                  value={exchangeRate || ''}
                  onChange={(e) => setExchangeRate(Number(e.target.value))}
                  required
                />
              )}

              {/* 3. Loan Direction */}
              <Select
                label="Loan Direction"
                options={loanTypeOptions}
                value={loanType}
                onChange={(val) => setLoanType(val)}
                required
              />

              {/* 4. Select Party Account */}
              <Select
                label="Select Party Account"
                options={partyOptions}
                value={partyId}
                onChange={(val) => setPartyId(val)}
                placeholder="Select account"
                shortcutType="account"
                required
              />

              {/* 5. Cash / Bank Account */}
              <Select
                label="Cash / Bank Account"
                options={cashBankOptions}
                value={cashBankAccountId}
                onChange={(val) => setCashBankAccountId(val)}
                placeholder="Select asset account"
                shortcutType="account"
                required
              />

              {/* 6. Loan Date */}
              <Input
                type="date"
                label="Loan Date"
                value={loanDate}
                onChange={(e) => setLoanDate(e.target.value)}
                required
              />

              {/* 7. Principal Amount */}
              <Input
                type="number"
                label={`Principal Amount (${transactionCurrency === 'USD' ? '$' : '₹'})`}
                value={principalAmount || ''}
                onChange={(e) => setPrincipalAmount(Number(e.target.value))}
                required
                error={isOverLimit ? 'Principal exceeds available cash' : undefined}
              />
              {isCashLoan && transactionCurrency === 'INR' && principalAmount >= 20000 && (
                <div style={{ gridColumn: '1 / -1', fontSize: '12px', fontWeight: 600, color: 'var(--color-danger)' }}>
                  Warning: {loanType === 'GIVEN' ? 'Sec 269SS/269T' : 'Sec 269SS'} - a loan or deposit of ₹20,000 or more in cash is not permitted. Use a bank ledger.
                </div>
              )}

              {/* 8. Rate (Annual %) */}
              <Input
                type="number"
                step="0.01"
                label="Rate (Annual %)"
                value={interestRate ?? 0}
                onChange={(e) => setInterestRate(Number(e.target.value))}
                required
              />

              {/* 9. Interest Type */}
              <Select
                label="Interest Type"
                options={interestTypeOptions}
                value={interestType}
                onChange={(val) => setInterestType(val)}
                required
              />

              {/* 10. Duration (Months) */}
              <Input
                type="number"
                label="Duration (Months)"
                value={durationMonths || ''}
                onChange={(e) => setDurationMonths(Number(e.target.value))}
                required
              />

              {/* 11. Compounding Frequency (if COMPOUND) */}
              {interestType === 'COMPOUND' && (
                <Select
                  label="Compounding Frequency"
                  options={frequencyOptions}
                  value={compoundingFrequency}
                  onChange={(val) => setCompoundingFrequency(val)}
                  required
                />
              )}
            </div>

            {isOverLimit && (
              <p style={{ fontSize: '12px', color: 'var(--color-danger)', fontWeight: 600, margin: 0 }}>
                ⚠️ Principal exceeds available Cash on Hand!
              </p>
            )}

            {/* Narration Row */}
            <div>
              <Input
                type="text"
                label="Narration / Remarks"
                placeholder="Enter custom narration note..."
                value={narration}
                onChange={(e) => setNarration(e.target.value)}
              />
            </div>

            {/* Calculations Preview and Submit Row */}
            <div style={{
              display: 'flex',
              gap: '20px',
              alignItems: 'center',
              justifyContent: 'space-between',
              borderTop: '1px solid var(--color-border)',
              paddingTop: '16px',
              marginTop: '8px'
            }}>
              {/* Calculations Preview Panel */}
              <div style={{
                background: 'var(--color-surface-hover)',
                border: '1px solid var(--color-border)',
                borderRadius: '8px',
                padding: '12px 18px',
                display: 'flex',
                gap: '24px',
                flex: 1,
                alignItems: 'center'
              }}>
                <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Preview Calculation ({transactionCurrency}):
                </div>
                <div style={{ display: 'flex', gap: '24px', flex: 1, justifyContent: 'space-around' }}>
                  <div style={{ fontSize: '12px', color: 'var(--color-text)' }}>
                    <span>Principal: </span>
                    <span style={{ fontWeight: 600 }}>{transactionCurrency === 'USD' ? '$' : '₹'} {principalAmount.toLocaleString(transactionCurrency === 'USD' ? 'en-US' : 'en-IN', { minimumFractionDigits: 2 })}</span>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--color-text)' }}>
                    <span>Interest: </span>
                    <span style={{ fontWeight: 600, color: 'var(--color-primary)' }}>{transactionCurrency === 'USD' ? '$' : '₹'} {previewInterest.toLocaleString(transactionCurrency === 'USD' ? 'en-US' : 'en-IN', { minimumFractionDigits: 2 })}</span>
                  </div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-success)' }}>
                    <span>Repayable: </span>
                    <span>{transactionCurrency === 'USD' ? '$' : '₹'} {previewRepayable.toLocaleString(transactionCurrency === 'USD' ? 'en-US' : 'en-IN', { minimumFractionDigits: 2 })}</span>
                  </div>
                </div>
              </div>

              <div style={{ minWidth: '220px' }}>
                <Button type="submit" disabled={isOverLimit} style={{ width: '100%' }}>
                  Save Loan Voucher
                </Button>
              </div>
            </div>
          </form>
        </div>

        {/* Listing Grid Panel */}
        <div style={{
          background: 'var(--color-surface)',
          border: '1px solid var(--color-border)',
          borderRadius: '8px',
          padding: '20px',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px'
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h2 style={{ fontSize: '15px', fontWeight: 700, margin: 0, color: 'var(--color-text)' }}>Loans Ledger</h2>
            {showMonthFilter && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text-secondary)' }}>Filter by Month:</span>
                <select
                  value={selectedMonth}
                  onChange={(e) => setSelectedMonth(e.target.value)}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-background)',
                    color: 'var(--color-text-primary)',
                    fontSize: '12px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    outline: 'none',
                  }}
                >
                  <option value="ALL">All Months</option>
                  <option value="0">Jan</option>
                  <option value="1">Feb</option>
                  <option value="2">Mar</option>
                  <option value="3">Apr</option>
                  <option value="4">May</option>
                  <option value="5">Jun</option>
                  <option value="6">Jul</option>
                  <option value="7">Aug</option>
                  <option value="8">Sep</option>
                  <option value="9">Oct</option>
                  <option value="10">Nov</option>
                  <option value="11">Dec</option>
                </select>
              </div>
            )}
          </div>
          <DataGrid
            columns={columns}
            data={filteredLoans}
            keyField="id"
            loading={loading}
            emptyTitle="No Loan Entries"
            emptyDescription="Create a given or taken loan entry to start tracking ledger balances."
          />
        </div>
      </div>

      {/* Repayments Modal */}
      {selectedLoan && (
        <div style={{
          position: 'fixed',
          inset: 0,
          background: 'rgba(0, 0, 0, 0.4)',
          backdropFilter: 'blur(3px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 'var(--z-modal)'
        }}>
          <div style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
            borderRadius: '10px',
            padding: '24px',
            width: '400px',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
            boxShadow: 'var(--shadow-lg)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--color-border)', paddingBottom: '12px' }}>
              <h3 style={{ fontSize: '16px', fontWeight: 700, margin: 0 }}>Record Repayment</h3>
              <button
                onClick={() => setSelectedLoan(null)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  fontSize: '13px',
                  fontWeight: 600,
                  color: 'var(--color-text-secondary)',
                  cursor: 'pointer'
                }}
              >
                Cancel
              </button>
            </div>

            {/* Dynamic calculations for pro-rata interest preview inside Repayment popup */}
            {(() => {
              const startDate = new Date(selectedLoan.loanDate);
              const endDate = new Date(repayDate);
              const diffTime = Math.max(0, endDate.getTime() - startDate.getTime());
              const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
              const elapsedMonths = Math.max(0.1, (diffDays / 365) * 12);

              const principal = Number(selectedLoan.principalAmount);
              const rate = Number(selectedLoan.interestRate);
              const type = selectedLoan.interestType;
              const freq = selectedLoan.compoundingFrequency;
              
              const t = elapsedMonths / 12;
              let computedInterest = 0;
              if (type === 'SIMPLE') {
                computedInterest = (principal * rate * t) / 100;
              } else {
                let n = 1;
                if (freq === 'MONTHLY') n = 12;
                else if (freq === 'QUARTERLY') n = 4;
                
                const r = rate / 100;
                const amount = principal * Math.pow(1 + r / n, n * t);
                computedInterest = amount - principal;
              }
              
              computedInterest = Math.round(computedInterest * 100) / 100;
              const adjustedRepayable = principal + computedInterest;
              const adjustedRemaining = Math.max(0, adjustedRepayable - Number(selectedLoan.amountRepaid));

              const selectedAcc = cashBankAccounts.find(a => String(a.id) === repayCashBankAccountId);
              const isBankMode = selectedAcc ? (selectedAcc.accountName.toLowerCase().includes('bank') || (selectedAcc as any).accountGroup?.groupName?.toLowerCase().includes('bank')) : false;

              return (
                <>
                  <div style={{
                    background: 'var(--color-surface-hover)',
                    padding: '12px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    fontSize: '12px'
                  }}>
                    <div><strong>Voucher:</strong> {selectedLoan.voucherNumber}</div>
                    <div><strong>Party:</strong> {selectedLoan.party?.accountName}</div>
                    <div><strong>Interest Rate:</strong> {selectedLoan.interestRate}% ({selectedLoan.interestType})</div>
                    <div><strong>Duration Elapsed:</strong> {diffDays} Days ({elapsedMonths.toFixed(1)} Months)</div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid var(--color-border)', paddingTop: '6px' }}>
                      <span>Pro-Rata Repayable:</span>
                      <strong>₹ {adjustedRepayable.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</strong>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--color-danger)' }}>
                      <span>Remaining Balance:</span>
                      <strong>₹ {adjustedRemaining.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</strong>
                    </div>
                  </div>

                  <form onSubmit={handleRepayment} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    <Select
                      label="Payment Method (Cash / Bank Account) *"
                      options={cashBankOptions}
                      value={repayCashBankAccountId}
                      onChange={(val) => setRepayCashBankAccountId(val)}
                      placeholder="Select Cash or Bank account"
                      shortcutType="account"
                      required
                    />

                    {selectedAcc && (
                      <div style={{ fontSize: '11px', fontWeight: 600, color: isBankMode ? 'var(--color-primary)' : 'var(--color-success)', marginTop: '-8px' }}>
                        ℹ️ Transaction will post to Cash & Bank Book as a {isBankMode ? 'BANK' : 'CASH'} Repayment Entry.
                      </div>
                    )}

                    <Input
                      type="date"
                      label="Repayment Date *"
                      value={repayDate}
                      onChange={(e) => setRepayDate(e.target.value)}
                      required
                    />

                    <Input
                      type="number"
                      label="Repayment Amount *"
                      value={repayAmount || ''}
                      onChange={(e) => setRepayAmount(Number(e.target.value))}
                      required
                    />

                    <Input
                      type="text"
                      label="Remarks"
                      placeholder="Narration notes"
                      value={repayNarration}
                      onChange={(e) => setRepayNarration(e.target.value)}
                    />

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '4px' }}>
                      <Button type="submit">
                        Record Payment
                      </Button>
                      <Button type="button" variant="secondary" onClick={() => setSelectedLoan(null)}>
                        Close
                      </Button>
                    </div>
                  </form>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* Write-off Modal */}
      {selectedLoan && writeOffModalOpen && (
        <div style={{
          position: 'fixed',
          inset: 0,
          background: 'rgba(0, 0, 0, 0.4)',
          backdropFilter: 'blur(3px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 'var(--z-modal)'
        }}>
          <div style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
            borderRadius: '10px',
            padding: '24px',
            width: '400px',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
            boxShadow: 'var(--shadow-lg)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--color-border)', paddingBottom: '12px' }}>
              <h3 style={{ fontSize: '16px', fontWeight: 700, margin: 0, color: 'var(--color-danger)' }}>Record Write-Off / Bad Debt</h3>
              <button
                onClick={() => {
                  setSelectedLoan(null);
                  setWriteOffModalOpen(false);
                }}
                style={{
                  background: 'transparent',
                  border: 'none',
                  fontSize: '13px',
                  fontWeight: 600,
                  color: 'var(--color-text-secondary)',
                  cursor: 'pointer'
                }}
              >
                Cancel
              </button>
            </div>

            <form onSubmit={handleWriteOff} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <Select
                label="Expense/Income Write-Off Account *"
                value={writeOffAccountId}
                onChange={(val) => setWriteOffAccountId(val)}
                options={[
                  { value: '', label: 'Select Destination Account' },
                  ...parties
                    .filter(a => a.id !== selectedLoan.partyId)
                    .map((p) => ({ value: String(p.id), label: p.accountName }))
                ]}
                shortcutType="account"
                required
              />

              <Input
                type="date"
                label="Write-Off Date *"
                value={writeOffDate}
                onChange={(e) => setWriteOffDate(e.target.value)}
                required
              />

              <Input
                type="number"
                step="any"
                label="Write-Off Amount *"
                value={writeOffAmount || ''}
                onChange={(e) => setWriteOffAmount(Number(e.target.value))}
                required
              />

              <Input
                type="text"
                label="Remarks"
                placeholder="Bad debt write-off narration"
                value={writeOffNarration}
                onChange={(e) => setWriteOffNarration(e.target.value)}
              />

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '4px' }}>
                <Button type="submit" style={{ background: 'var(--color-danger)', borderColor: 'var(--color-danger)' }}>
                  Confirm Write-Off
                </Button>
                <Button type="button" variant="secondary" onClick={() => {
                  setSelectedLoan(null);
                  setWriteOffModalOpen(false);
                }}>
                  Close
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {printData && (
        <PrintTemplate
          type="LOAN"
          data={printData}
          layoutConfig={printConfig}
          onClose={() => {
            setPrintData(null);
            setPrintConfig(null);
          }}
        />
      )}
    </div>
  );
};
