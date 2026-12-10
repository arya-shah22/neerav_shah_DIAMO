// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Challan Form Page (Stage 6)
// ═══════════════════════════════════════════════════════════════

import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Save, ArrowLeft, Plus, Trash2, Printer } from 'lucide-react';
import { useIpc } from '../../hooks/useIpc';
import { useActiveCompany } from '../../hooks/useActiveCompany';
import { useCompanyStore } from '../../state/company-store';
import { useAuthStore } from '../../state/auth-store';
import { Button, Input, Select, Badge, useToast } from '../../components/ui';
import { PrintTemplate } from '../../components/ui/PrintTemplate';
import {
  ChallanPurpose, ChallanStatus, CHALLAN_PURPOSE_LABELS, IChallanItem, CHALLAN_STATUS_BADGE_VARIANT,
  getChallanStatusLabel, getChallanStatusOptions, getChallanTerms,
} from './challan.types';
import { buildChallanPrintConfig, buildChallanPrintData, challanPurposeToVoucherType } from './challan-print';
import { localDateInput } from '../../../shared/utils/formatters';
import { isInvoiceParty } from '../../utils/party-filter';

interface FormPageProps {
  purpose: ChallanPurpose;
  viewMode?: boolean;
}

interface AccountObj {
  id: number;
  accountName: string;
  isBroker: boolean;
  city: string | null;
  mobile: string | null;
  gstinNumber: string | null;
}

interface QualityObj {
  id: number;
  qualityName: string;
  hsnNumber?: string | null;
  isService?: boolean;
}

interface StockPacketObj {
  id: number;
  stockIdNumber: string;
  caratWeight: number;
  pieceCount: number;
  costPerCarat: number;
  targetSaleRate?: number | null;
  targetSaleRateCurrency?: string | null;
  costPerCaratInr?: number | null;
  originalCurrency?: 'USD' | 'INR';
  qualityId: number;
  currentStatus: string;
  quality?: {
    id: number;
    qualityName: string;
  };
}

export const ChallanFormPage: React.FC<FormPageProps> = ({ purpose, viewMode = false }) => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const { companyId, activeCompany } = useActiveCompany();
  const activeFinancialYear = useCompanyStore((s) => s.activeFinancialYear);
  const userId = useAuthStore((s) => s.user?.id);
  const terms = getChallanTerms(purpose);
  const allowPartPacket = purpose === 'JOB_WORK';

  const [parties, setParties] = useState<AccountObj[]>([]);
  const [qualities, setQualities] = useState<QualityObj[]>([]);
  const [availablePackets, setAvailablePackets] = useState<StockPacketObj[]>([]);
  const [previewVoucherNo, setPreviewVoucherNo] = useState('');
  const [loadingChallan, setLoadingChallan] = useState(false);
  const [showPrintModal, setShowPrintModal] = useState(false);
  const [showPrintPreview, setShowPrintPreview] = useState(false);
  const [challanStatus, setChallanStatus] = useState<string>('ISSUED');
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [targetStatus, setTargetStatus] = useState<string>('');
  const [returnItems, setReturnItems] = useState<{ id: number; rowNumber: number; qualityName: string; carats: number; pieces: number; returnedCarats: number; returnedPieces: number }[]>([]);
  const [packetLimits, setPacketLimits] = useState<Record<number, { carats: number; pieces: number }>>({});
  const [partyDetails, setPartyDetails] = useState<{ stateCode?: string | null; addressLine1?: string | null; addressLine2?: string | null } | null>(null);

  // Form states
  const [challanDate, setChallanDate] = useState(localDateInput());
  const [partyId, setPartyId] = useState<string>('');
  const [mobile, setMobile] = useState('');
  const [city, setCity] = useState('');
  const [gstin, setGstin] = useState('');
  const [expectedReturnDate, setExpectedReturnDate] = useState('');
  const [narration, setNarration] = useState('');
  const [challanNumber, setChallanNumber] = useState('');
  const [isManualBillNumber, setIsManualBillNumber] = useState(false);

  const [transactionCurrency, setTransactionCurrency] = useState<'INR' | 'USD'>('INR');
  // No made-up default rate: prefilled from the latest saved rate for a new voucher, or the voucher's own rate.
  const [exchangeRate, setExchangeRate] = useState<number>(0);

  // Items grid
  const [items, setItems] = useState<Partial<IChallanItem>[]>([
    { rowNumber: 1, qualityId: 0, carats: 0, pieces: 1, rate: 0, amount: 0, stockPacketId: null, remarks: '' }
  ]);

  const [printConfig, setPrintConfig] = useState<any>(null);
  const { invoke: fetchAccounts } = useIpc<AccountObj[]>('account:list');
  const { invoke: fetchQualities } = useIpc<QualityObj[]>('quality:list');
  const { invoke: fetchStockPackets } = useIpc<StockPacketObj[]>('stock:list');
  const { invoke: fetchPreviewNo } = useIpc<string>('challan:preview-number');
  const { invoke: fetchChallan } = useIpc<any>('challan:get');
  const { invoke: createChallan } = useIpc('challan:create');
  const { invoke: updateChallan } = useIpc('challan:update');
  const { invoke: updateChallanStatus } = useIpc('challan:update-status');
  const { invoke: getTemplateConfig } = useIpc<any>('print:get-template-config');
  const { invoke: fetchLatestRate } = useIpc<any>('exchange-rate:latest');

  const handleOpenPrintPreview = async () => {
    setShowPrintModal(false);
    let raw: any = null;
    if (companyId) {
      const res = await getTemplateConfig({ companyId, voucherType: challanPurposeToVoucherType(purpose) });
      if (res?.success && res?.data) raw = res.data;
    }
    setPrintConfig(buildChallanPrintConfig(raw, purpose, activeCompany?.companyName || ''));
    setShowPrintPreview(true);
  };

  const listRoute = purpose === 'TRADING_JHANGHAD'
    ? '/transactions/challans/trading'
    : purpose === 'JOB_WORK'
      ? '/transactions/challans/job-work'
      : purpose === 'SALE_ORDER'
        ? '/transactions/orders/sales'
        : '/transactions/orders/purchases';

  // Load dependency masters
  useEffect(() => {
    if (!companyId) return;
    fetchAccounts({ companyId }).then((res) => {
      if (res.success && res.data) setParties(res.data.filter(isInvoiceParty));
    });
    fetchQualities({ companyId }).then((res) => {
      // Filter out service qualities for issues, keep for orders
      if (res.success && res.data) {
        setQualities(purpose === 'TRADING_JHANGHAD' || purpose === 'JOB_WORK' 
          ? res.data.filter(q => !q.isService) 
          : res.data
        );
      }
    });
    fetchStockPackets({ companyId }).then((res) => {
      if (res.success && res.data) {
        // Show AVAILABLE packets, plus packets currently on this challan if editing
        setAvailablePackets(res.data.filter(p => p.currentStatus === 'AVAILABLE'));
      }
    });

    if (!id && activeFinancialYear) {
      fetchPreviewNo({ companyId, financialYearId: activeFinancialYear.id, purpose }).then((res) => {
        if (res.success && res.data) {
          setPreviewVoucherNo(res.data);
          setChallanNumber(res.data);
        }
      });
    }
    if (!id) {
      fetchLatestRate({ companyId }).then((res: any) => {
        const latest = Number(res?.data?.exchangeRate);
        if (res?.success && latest > 0) setExchangeRate(latest);
      });
    }
  }, [companyId, id, purpose, activeFinancialYear, fetchAccounts, fetchQualities, fetchStockPackets, fetchPreviewNo, fetchLatestRate]);

  useEffect(() => {
    if (!companyId) return;
    const handleShortcutSuccess = async () => {
      const [accRes, qlyRes] = await Promise.all([
        fetchAccounts({ companyId }),
        fetchQualities({ companyId }),
      ]);
      if (accRes.success && accRes.data) {
        setParties(accRes.data.filter(isInvoiceParty));
      }
      if (qlyRes.success && qlyRes.data) {
        setQualities(qlyRes.data);
      }
    };
    window.addEventListener('shortcut-master-success', handleShortcutSuccess);
    return () => window.removeEventListener('shortcut-master-success', handleShortcutSuccess);
  }, [companyId, fetchAccounts, fetchQualities]);

  // Load existing challan details for edit or view mode
  useEffect(() => {
    if (!id || !companyId) return;
    setLoadingChallan(true);
    fetchChallan({ id: Number(id), companyId }).then((res) => {
      setLoadingChallan(false);
      if (res.success && res.data) {
        const c = res.data;
        setPreviewVoucherNo(c.voucherNumber);
        setChallanNumber(c.challanNumber);
        setChallanDate(new Date(c.challanDate).toISOString().split('T')[0]);
        setPartyId(String(c.partyId));
        setMobile(c.party?.mobile || '');
        setCity(c.party?.city || '');
        setGstin(c.party?.gstinNumber || '');
        setExpectedReturnDate(c.expectedReturnDate ? new Date(c.expectedReturnDate).toISOString().split('T')[0] : '');
        setNarration(c.narration || '');
        setChallanStatus(c.status);
        setPartyDetails(c.party ? { stateCode: c.party.stateCode, addressLine1: c.party.addressLine1, addressLine2: c.party.addressLine2 } : null);
        if (c.transactionCurrency) setTransactionCurrency(c.transactionCurrency);
        if (c.exchangeRate) setExchangeRate(Number(c.exchangeRate));

        // If editing, append this challan's stock packets to available packets list so they don't disappear from the selector
        const usedPackets = c.items
          .filter((it: any) => it.stockPacketId)
          .map((it: any) => ({
            id: it.stockPacketId,
            stockIdNumber: it.stockPacketIdNumber || `Packet #${it.stockPacketId}`,
            caratWeight: Number(it.carats),
            pieceCount: it.pieces,
            costPerCarat: Number(it.rate),
            qualityId: it.qualityId,
            currentStatus: 'AVAILABLE'
          }));
        if (usedPackets.length > 0) {
          setAvailablePackets(prev => [...prev, ...usedPackets]);
        }
        // Rows on a saved challan may not issue more than they already hold (the packet's
        // remaining weight is not known here); the server checks the real packet weight.
        const limits: Record<number, { carats: number; pieces: number }> = {};
        c.items.forEach((it: any) => {
          if (it.stockPacketId) limits[it.stockPacketId] = { carats: Number(it.carats), pieces: it.pieces };
        });
        setPacketLimits(prev => ({ ...limits, ...prev }));

        setItems(c.items.map((it: any) => ({
          id: it.id,
          rowNumber: it.rowNumber,
          qualityId: it.qualityId,
          carats: Number(it.carats),
          pieces: it.pieces,
          rate: Number(it.rate),
          amount: Number(it.amount),
          stockPacketId: it.stockPacketId || null,
          stockPacketIdNumber: it.stockPacketIdNumber || null,
          remarks: it.remarks || '',
          returnedCarats: Number(it.returnedCarats) || 0,
          returnedPieces: Number(it.returnedPieces) || 0,
        })));
      } else {
        showToast(res.error || 'Failed to load challan', 'error');
      }
    });
  }, [id, companyId, fetchChallan, showToast]);

  // Handle party auto-fill
  const handlePartyChange = (value: string) => {
    setPartyId(value);
    const selected = parties.find(p => p.id === Number(value));
    setPartyDetails(selected ? { stateCode: (selected as any).stateCode, addressLine1: (selected as any).addressLine1, addressLine2: (selected as any).addressLine2 } : null);
    if (selected) {
      setMobile(selected.mobile || '');
      setCity(selected.city || '');
      setGstin(selected.gstinNumber || '');
    } else {
      setMobile('');
      setCity('');
      setGstin('');
    }
  };

  // Add/Remove grid row
  const addRow = () => {
    setItems(prev => [
      ...prev,
      { rowNumber: prev.length + 1, qualityId: 0, carats: 0, pieces: 1, rate: 0, amount: 0, stockPacketId: null, remarks: '' }
    ]);
  };

  const removeRow = (index: number) => {
    if (items.length === 1) return;
    const updated = items.filter((_, i) => i !== index).map((row, i) => ({
      ...row,
      rowNumber: i + 1
    }));
    setItems(updated);
  };

  // Handle currency toggle with automatic rate conversion
  const handleCurrencyChange = (newCurr: 'INR' | 'USD') => {
    if (newCurr === transactionCurrency) return;
    const rate = Number(exchangeRate) || 0;
    if (!(rate > 0) && items.some(row => Number(row.rate) > 0)) {
      showToast('Enter the exchange rate before switching currency, so the rates can be converted', 'error');
      return;
    }
    const updated = items.map((row) => {
      if (!row.rate) return row;
      const newRate = newCurr === 'INR'
        ? Math.round(Number(row.rate) * rate * 100) / 100
        : Math.round((Number(row.rate) / rate) * 100) / 100;
      const carats = Number(row.carats) || 0;
      return {
        ...row,
        rate: newRate,
        amount: Math.round(carats * newRate * 100) / 100,
      };
    });
    setTransactionCurrency(newCurr);
    setItems(updated);
  };

  const handleExchangeRateChange = (newRate: number) => {
    setExchangeRate(newRate);
  };

  // Handle row changes
  const handleRowChange = (index: number, field: keyof IChallanItem, value: any) => {
    const updated = [...items];
    const row = { ...updated[index] };

    if (field === 'stockPacketId') {
      const pktId = value ? Number(value) : null;
      row.stockPacketId = pktId;
      if (pktId) {
        const pkt = availablePackets.find(p => p.id === pktId);
        if (pkt) {
          row.qualityId = pkt.qualityId;
          row.carats = pkt.caratWeight;
          row.pieces = pkt.pieceCount;
          row.stockPacketIdNumber = pkt.stockIdNumber;
          setPacketLimits(prev => ({ ...prev, [pkt.id]: { carats: Number(pkt.caratWeight), pieces: pkt.pieceCount } }));
          const pktCurr = pkt.originalCurrency || (pkt.targetSaleRateCurrency as any) || (pkt.costPerCarat < 1000 ? 'USD' : 'INR');
          const origRate = pkt.targetSaleRate || pkt.costPerCarat || 0;
          const rateVal = Number(exchangeRate) || 0;

          // Convert rate if packet original currency differs from form transaction currency.
          // Without an exchange rate the rate is left for the user to enter.
          let calculatedRate = origRate;
          if (pktCurr !== transactionCurrency) {
            if (rateVal > 0) {
              calculatedRate = pktCurr === 'USD'
                ? Math.round(origRate * rateVal * 100) / 100
                : Math.round((origRate / rateVal) * 100) / 100;
            } else {
              calculatedRate = 0;
              showToast('Enter the exchange rate to convert the packet rate', 'info');
            }
          }

          row.rate = calculatedRate;
          row.amount = Math.round(pkt.caratWeight * calculatedRate * 100) / 100;
        }
      } else {
        row.stockPacketIdNumber = null;
      }
    } else {
      // Part of a packet may be issued on a job-work challan, never more than the packet holds (CH-04)
      if (row.stockPacketId && (field === 'carats' || field === 'pieces')) {
        const limit = packetLimits[row.stockPacketId];
        const num = Number(value) || 0;
        if (limit && field === 'carats' && num > limit.carats + 0.0005) {
          showToast(`This packet has only ${limit.carats.toFixed(3)} ct`, 'error');
          return;
        }
        if (limit && field === 'pieces' && num > limit.pieces) {
          showToast(`This packet has only ${limit.pieces} pcs`, 'error');
          return;
        }
      }
      row[field] = value as never;
      if (field === 'carats' || field === 'rate') {
        const carats = field === 'carats' ? Number(value) : (row.carats || 0);
        const rate = field === 'rate' ? Number(value) : (row.rate || 0);
        row.amount = Math.round(carats * rate * 100) / 100;
      }
    }

    updated[index] = row;
    setItems(updated);
  };

  const calculateTotals = () => {
    let carats = 0;
    let pieces = 0;
    let amount = 0;
    items.forEach(row => {
      carats += Number(row.carats) || 0;
      pieces += Number(row.pieces) || 0;
      amount += Number(row.amount) || 0;
    });
    return { carats, pieces, amount };
  };

  const { carats: totalCarats, pieces: totalPieces, amount: totalAmount } = calculateTotals();

  const handleSave = async () => {
    if (!companyId || !activeFinancialYear) return;
    if (!partyId) {
      showToast('Please select a target party (To)', 'error');
      return;
    }

    const invalidRow = items.find(it => !it.qualityId || !it.carats || it.carats <= 0);
    if (invalidRow) {
      showToast('Please ensure all items have selected qualities and carats greater than 0', 'error');
      return;
    }
    if (transactionCurrency === 'USD' && !(Number(exchangeRate) > 0)) {
      showToast('Please enter the exchange rate for a USD voucher', 'error');
      return;
    }

    const payload = {
      companyId,
      financialYearId: activeFinancialYear?.id,
      purpose,
      partyId: Number(partyId),
      partyName: parties.find(p => p.id === Number(partyId))?.accountName || '',
      challanDate,
      expectedReturnDate: expectedReturnDate || null,
      narration,
      transactionCurrency,
      exchangeRate: Number(exchangeRate) > 0 ? Number(exchangeRate) : null,
      isManualBillNumber,
      challanNumber: isManualBillNumber ? challanNumber : previewVoucherNo,
      billNumber: isManualBillNumber ? challanNumber : previewVoucherNo,
      mobile: mobile || null,
      city: city || null,
      gstin: gstin || null,
      items: items.map(it => ({
        qualityId: Number(it.qualityId),
        carats: Number(it.carats),
        pieces: Number(it.pieces) || 1,
        rate: Number(it.rate) || 0,
        stockPacketId: it.stockPacketId ? Number(it.stockPacketId) : null,
        remarks: it.remarks || ''
      }))
    };

    const res = id
      ? await updateChallan({ id: Number(id), companyId, data: payload, userId })
      : await createChallan({ companyId, financialYearId: activeFinancialYear.id, data: payload, userId });

    if (res.success) {
      showToast(`${terms.docName} ${id ? 'updated' : 'created'} successfully`, 'success');
      navigate(listRoute);
    } else {
      showToast(res.error || `Failed to save ${terms.docName.toLowerCase()}`, 'error');
    }
  };

  const executeStatusUpdate = async (status: string, partialItems?: typeof returnItems) => {
    if (!companyId || !id) return;
    const res = await updateChallanStatus({
      id: Number(id),
      companyId,
      status,
      userId,
      items: partialItems ? partialItems.map(it => ({
        id: it.id,
        returnedCarats: Number(it.returnedCarats) || 0,
        returnedPieces: Number(it.returnedPieces) || 0
      })) : undefined
    });
    if (res.success) {
      showToast(`Status updated to ${getChallanStatusLabel(status, purpose)}`, 'success');
      setChallanStatus(status);
      setShowStatusModal(false);
      // Reload details
      fetchChallan({ id: Number(id), companyId }).then((res2: any) => {
        if (res2.success && res2.data) {
          setItems(res2.data.items.map((it: any) => ({
            id: it.id,
            rowNumber: it.rowNumber,
            qualityId: it.qualityId,
            carats: Number(it.carats),
            pieces: it.pieces,
            rate: Number(it.rate),
            amount: Number(it.amount),
            stockPacketId: it.stockPacketId || null,
            stockPacketIdNumber: it.stockPacketIdNumber || null,
            remarks: it.remarks || '',
            returnedCarats: Number(it.returnedCarats) || 0,
            returnedPieces: Number(it.returnedPieces) || 0
          })));
        }
      });
    } else {
      showToast(res.error || 'Failed to update status', 'error');
    }
  };

  const handleStatusChange = async (newStatus: string) => {
    if (!newStatus || newStatus === challanStatus) return;
    setTargetStatus(newStatus);

    // Job-work "Returned" asks for the received weight per line (process loss = issued - received)
    if (newStatus === 'PARTIAL_RETURN' || (newStatus === 'RETURNED' && purpose === 'JOB_WORK')) {
      const fullReturn = newStatus === 'RETURNED';
      const itemsToReturn = items.map(it => ({
        id: it.id || 0,
        rowNumber: it.rowNumber || 1,
        qualityName: qualities.find(q => q.id === Number(it.qualityId))?.qualityName || '—',
        carats: Number(it.carats) || 0,
        pieces: Number(it.pieces) || 1,
        returnedCarats: fullReturn && !Number(it.returnedCarats) ? Number(it.carats) || 0 : Number(it.returnedCarats) || 0,
        returnedPieces: fullReturn && !Number(it.returnedPieces) ? Number(it.pieces) || 0 : Number(it.returnedPieces) || 0,
      }));
      setReturnItems(itemsToReturn);
      setShowStatusModal(true);
    } else if (newStatus === 'CONVERTED') {
      const queryParams = new URLSearchParams();
      if (id) queryParams.set('challanId', String(id));
      if (purpose === 'JOB_WORK') {
        const firstPacketId = items.find((it) => it.stockPacketId)?.stockPacketId;
        if (firstPacketId) queryParams.set('packetId', String(firstPacketId));
        navigate(`/inventory/stock-conversion/new?${queryParams.toString()}`);
      } else {
        // Memo / sales order -> sale invoice; purchase order -> purchase invoice (CH-02)
        navigate(`${purpose === 'PURCHASE_ORDER' ? '/transactions/purchases/new' : '/transactions/sales/new'}?${queryParams.toString()}`);
      }
    } else if (newStatus === 'RETURNED') {
      if (confirm('Mark this challan as completely returned? All items will be marked fully returned, and reserved stock packets will become AVAILABLE.')) {
        await executeStatusUpdate(newStatus);
      }
    } else {
      if (confirm(`Change status to ${getChallanStatusLabel(newStatus, purpose)}?`)) {
        await executeStatusUpdate(newStatus);
      }
    }
  };

  const triggerDirectPrint = () => {
    setShowPrintModal(false);
    window.print();
  };

  if (loadingChallan) {
    return <p style={{ color: 'var(--color-text-secondary)' }}>Loading details...</p>;
  }

  // ─── Render Print Layout ───
  if (showPrintPreview && activeCompany) {
    const selectedParty = parties.find(p => p.id === Number(partyId));

    const totalAmt = items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
    const challanPrintData = buildChallanPrintData({
      voucherNumber: challanNumber || previewVoucherNo,
      challanDate,
      expectedReturnDate: expectedReturnDate || null,
      transactionCurrency,
      exchangeRate,
      totalAmount: totalAmt,
      party: selectedParty ? {
        accountName: selectedParty.accountName,
        city: city || selectedParty.city,
        mobile: mobile || selectedParty.mobile,
        gstinNumber: gstin || selectedParty.gstinNumber,
        stateCode: partyDetails?.stateCode,
        addressLine1: partyDetails?.addressLine1,
        addressLine2: partyDetails?.addressLine2,
      } : null,
      items: items.map((item) => {
        const q = qualities.find(qq => qq.id === Number(item.qualityId));
        return {
          qualityName: q?.qualityName || 'Item',
          hsnCode: q?.hsnNumber || null,
          packetNo: item.stockPacketIdNumber || null,
          carats: Number(item.carats) || 0,
          pieces: Number(item.pieces) || 0,
          rate: Number(item.rate) || 0,
          amount: Number(item.amount) || 0,
          remarks: item.remarks || '',
        };
      }),
    }, purpose);

    return (
      <PrintTemplate
        type="INVOICE"
        data={challanPrintData}
        layoutConfig={printConfig}
        onClose={() => setShowPrintPreview(false)}
      />
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
      {/* Page Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <Button variant="ghost" onClick={() => navigate(listRoute)}>
            <ArrowLeft size={18} />
          </Button>
          <div>
            <h1 style={{ fontSize: 'var(--text-title)', fontWeight: 700, color: 'var(--color-primary)' }}>
              {viewMode ? 'View' : id ? 'Edit' : 'New'} {CHALLAN_PURPOSE_LABELS[purpose]}
            </h1>
            <p style={{ color: 'var(--color-text-secondary)', marginTop: '2px' }}>
              Voucher Number: <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{challanNumber || previewVoucherNo}</span>
            </p>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          {viewMode && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: 'var(--text-small)', color: 'var(--color-text-secondary)', fontWeight: 600 }}>STATUS:</span>
              <Badge variant={CHALLAN_STATUS_BADGE_VARIANT[challanStatus as ChallanStatus] || 'default'}>
                {getChallanStatusLabel(challanStatus, purpose)}
              </Badge>
              <div style={{ width: '180px' }}>
                <Select
                  value={challanStatus}
                  onChange={handleStatusChange}
                  options={getChallanStatusOptions(purpose, challanStatus)}
                  placeholder="Update Status"
                  searchable={false}
                  clearable={false}
                />
              </div>
            </div>
          )}
          {viewMode && (
            <Button variant="secondary" onClick={() => setShowPrintModal(true)} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Printer size={16} /> Print Options
            </Button>
          )}
          {!viewMode && (
            <Button variant="primary" onClick={handleSave} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Save size={16} /> Save Voucher
            </Button>
          )}
        </div>
      </div>

      {/* Main Form Fields Grid */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(4, 1fr)',
        gap: '16px',
        padding: '20px',
        background: 'var(--color-surface)',
        border: '1px solid var(--color-border)',
        borderRadius: 'var(--radius-lg)',
      }}>
        <div style={{ minWidth: '180px' }}>
          <Select
            label="Party Name (To) *"
            value={partyId}
            onChange={handlePartyChange}
            options={parties.map(p => ({ value: String(p.id), label: p.accountName }))}
            placeholder="Select Client/Party"
            disabled={viewMode}
            shortcutType="account"
          />
        </div>

        <Input
          label="Mobile No"
          value={mobile}
          onChange={(e) => setMobile(e.target.value)}
          placeholder="Client mobile"
          disabled={viewMode}
        />

        <Input
          label="City"
          value={city}
          onChange={(e) => setCity(e.target.value)}
          placeholder="Client city"
          disabled={viewMode}
        />

        <Input
          label="GSTIN No (Optional)"
          value={gstin}
          onChange={(e) => setGstin(e.target.value)}
          placeholder="GSTIN if any"
          disabled={viewMode}
        />

        <Input
          label={terms.dateLabel}
          type="date"
          value={challanDate}
          onChange={(e) => setChallanDate(e.target.value)}
          disabled={viewMode}
        />

        <Input
          label={terms.expectedDateLabel}
          type="date"
          value={expectedReturnDate}
          onChange={(e) => setExpectedReturnDate(e.target.value)}
          disabled={viewMode}
        />

        <Select
          label="Currency *"
          value={transactionCurrency}
          onChange={(val) => handleCurrencyChange(val as 'INR' | 'USD')}
          options={[
            { value: 'INR', label: 'INR (₹)' },
            { value: 'USD', label: 'USD ($)' },
          ]}
          disabled={viewMode}
        />

        <Input
          label={`Exchange Rate ($1 = ₹)${transactionCurrency === 'USD' ? ' *' : ''}`}
          type="number"
          value={exchangeRate || ''}
          onChange={(e) => handleExchangeRateChange(Number(e.target.value))}
          disabled={viewMode}
        />

      </div>

      {/* Bill Number Config Row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '16px', marginBottom: '16px', background: 'var(--color-row-alt)', padding: '12px', borderRadius: 'var(--radius-md)' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>
          <input type="checkbox" checked={isManualBillNumber} onChange={(e) => setIsManualBillNumber(e.target.checked)} disabled={viewMode} />
          Enter bill number manually
        </label>
        <div style={{ flex: 1, maxWidth: '300px' }}>
          <Input 
            placeholder={previewVoucherNo || "Auto-Generated sequential number"} 
            disabled={!isManualBillNumber || viewMode} 
            value={challanNumber}
            onChange={(e) => setChallanNumber(e.target.value)}
          />
        </div>
      </div>

      {/* Item Grid Table */}
      <div style={{
        padding: '20px',
        background: 'var(--color-surface)',
        border: '1px solid var(--color-border)',
        borderRadius: 'var(--radius-lg)',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
          <h3 style={{ fontSize: 'var(--text-heading)', fontWeight: 600, color: 'var(--color-primary)' }}>Line Items</h3>
          {!viewMode && (
            <Button variant="secondary" size="sm" onClick={addRow} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Plus size={14} /> Add Row
            </Button>
          )}
        </div>

        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ textAlign: 'left', borderBottom: '2px solid var(--color-border)' }}>
              {(purpose === 'TRADING_JHANGHAD' || purpose === 'JOB_WORK') && (
                <th style={{ padding: '8px 4px', width: '240px' }}>Select Stock Packet</th>
              )}
              <th style={{ padding: '8px 4px' }}>Description of Goods (Quality) *</th>
              <th style={{ padding: '8px 4px', width: '100px' }}>CARATS *</th>
              <th style={{ padding: '8px 4px', width: '80px' }}>Pieces</th>
              <th style={{ padding: '8px 4px', width: '140px' }}>Price / CARAT ({transactionCurrency === 'USD' ? '$' : '₹'})</th>
              <th style={{ padding: '8px 4px', width: '160px' }}>Total ({transactionCurrency === 'USD' ? '$' : '₹'})</th>
              <th style={{ padding: '8px 4px' }}>Remarks</th>
              {!viewMode && <th style={{ padding: '8px 4px', width: '60px' }}>Action</th>}
            </tr>
          </thead>
          <tbody>
            {items.map((row, idx) => {
              const otherSelectedIds = items
                .map((it, i) => i !== idx ? Number(it.stockPacketId) : 0)
                .filter(id => id > 0);
              const rawList = row.stockPacketId
                ? [...availablePackets, availablePackets.find(p => p.id === row.stockPacketId)].filter(Boolean) as StockPacketObj[]
                : availablePackets;
              const availableForThisRow = Array.from(new Map(rawList.map(p => [p.id, p])).values())
                .filter(p => !otherSelectedIds.includes(p.id));

              return (
                <tr key={idx} style={{ borderBottom: '1px solid var(--color-border)' }}>
                  {(purpose === 'TRADING_JHANGHAD' || purpose === 'JOB_WORK') && (
                    <td style={{ padding: '8px 4px', width: '240px' }}>
                      <Select
                        value={row.stockPacketId ? String(row.stockPacketId) : ''}
                        onChange={(val: string) => handleRowChange(idx, 'stockPacketId', val)}
                        options={availableForThisRow.map(p => {
                          const qName = p.quality?.qualityName || qualities.find(q => q.id === p.qualityId)?.qualityName || '';
                          const curr = p.originalCurrency || (p.targetSaleRateCurrency as any) || (p.costPerCarat < 1000 ? 'USD' : 'INR');
                          const rateVal = p.targetSaleRate || p.costPerCarat || 0;
                          const rateTag = curr === 'USD' ? `$${rateVal}/ct` : `₹${rateVal}/ct`;
                          return {
                            value: String(p.id),
                            label: `${p.stockIdNumber} ${qName ? `(${qName})` : ''} — ${rateTag} [${curr}]`,
                          };
                        })}
                        placeholder="Select Packet"
                        disabled={viewMode}
                      />
                    </td>
                  )}

                  <td style={{ padding: '8px 4px' }}>
                    <Select
                      value={row.qualityId ? String(row.qualityId) : ''}
                      onChange={(val: string) => handleRowChange(idx, 'qualityId', Number(val))}
                      options={qualities.map(q => ({ value: String(q.id), label: q.qualityName }))}
                      placeholder="Select Quality"
                      disabled={viewMode || !!row.stockPacketId}
                      shortcutType="quality"
                    />
                  </td>

                  <td style={{ padding: '8px 4px' }}>
                    <Input
                      type="number"
                      value={row.carats || ''}
                      onChange={(e) => handleRowChange(idx, 'carats', Number(e.target.value))}
                      disabled={viewMode || (!!row.stockPacketId && !allowPartPacket)}
                    />
                  </td>

                  <td style={{ padding: '8px 4px' }}>
                    <Input
                      type="number"
                      value={row.pieces || ''}
                      onChange={(e) => handleRowChange(idx, 'pieces', Number(e.target.value))}
                      disabled={viewMode || (!!row.stockPacketId && !allowPartPacket)}
                    />
                  </td>

                  <td style={{ padding: '8px 4px' }}>
                    <Input
                      type="number"
                      value={row.rate || ''}
                      onChange={(e) => handleRowChange(idx, 'rate', Number(e.target.value))}
                      disabled={viewMode}
                    />
                  </td>

                  <td style={{ padding: '8px 4px', fontWeight: 600, color: 'var(--color-primary)' }}>
                    {transactionCurrency === 'USD'
                      ? `$ ${Number(row.amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                      : `₹ ${Number(row.amount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                    }
                  </td>

                  <td style={{ padding: '8px 4px' }}>
                    <Input
                      value={row.remarks || ''}
                      onChange={(e) => handleRowChange(idx, 'remarks', e.target.value)}
                      placeholder="Optional notes"
                      disabled={viewMode}
                    />
                  </td>

                  {!viewMode && (
                    <td style={{ padding: '8px 4px' }}>
                      <Button variant="ghost" size="sm" onClick={() => removeRow(idx)} disabled={items.length === 1}>
                        <Trash2 size={14} color="var(--color-danger)" />
                      </Button>
                    </td>
                  )}
                </tr>
              );
            })}

            {/* Total Row */}
            <tr style={{ background: 'var(--color-bg-header)', fontWeight: 700 }}>
              {(purpose === 'TRADING_JHANGHAD' || purpose === 'JOB_WORK') && <td style={{ padding: '12px 8px' }}>Total Summary</td>}
              {!(purpose === 'TRADING_JHANGHAD' || purpose === 'JOB_WORK') && <td style={{ padding: '12px 8px' }}>Total Summary</td>}
              <td style={{ padding: '12px 8px' }}></td>
              <td style={{ padding: '12px 8px' }}>{totalCarats.toFixed(3)}</td>
              <td style={{ padding: '12px 8px' }}>{totalPieces}</td>
              <td style={{ padding: '12px 8px' }}></td>
              <td style={{ padding: '12px 8px', color: 'var(--color-success)' }}>
                {transactionCurrency === 'USD' ? (
                  <div>
                    <span>$ {totalAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                    <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>
                      {exchangeRate > 0
                        ? `₹ ${(Math.round(totalAmount * exchangeRate * 100) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (@ ₹${exchangeRate})`
                        : 'Exchange rate not entered'}
                    </div>
                  </div>
                ) : (
                  <span>₹ {totalAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                )}
              </td>
              <td style={{ padding: '12px 8px' }}></td>
              {!viewMode && <td></td>}
            </tr>
          </tbody>
        </table>
      </div>

      <div style={{
        padding: '20px',
        background: 'var(--color-surface)',
        border: '1px solid var(--color-border)',
        borderRadius: 'var(--radius-lg)',
      }}>
        <Input
          label="Narration / Public Notes"
          value={narration}
          onChange={(e) => setNarration(e.target.value)}
          placeholder="Enter terms, shipping info or private remarks"
          disabled={viewMode}
        />
      </div>

      {/* Print Options Dialog Modal */}
      {showPrintModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          width: '100vw',
          height: '100vh',
          background: 'rgba(0,0,0,0.5)',
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          zIndex: 999
        }}>
          <div style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
            borderRadius: '12px',
            padding: '24px',
            maxWidth: '400px',
            width: '100%',
            boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)'
          }}>
            <h3 style={{ fontSize: '16px', fontWeight: 700, marginBottom: '12px' }}>Choose Print Destination</h3>
            <p style={{ fontSize: 'var(--text-small)', color: 'var(--color-text-secondary)', marginBottom: '20px' }}>
              Select "Preview on Screen" to see the side-by-side copies, or "System Print" to send it straight to the printer.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <Button variant="primary" onClick={handleOpenPrintPreview}>
                Preview on Screen
              </Button>
              <Button variant="secondary" onClick={triggerDirectPrint}>
                System Print Dialog
              </Button>
              <Button variant="ghost" onClick={() => setShowPrintModal(false)} style={{ marginTop: '8px' }}>
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Partial Returns Dialog Modal */}
      {showStatusModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          width: '100vw',
          height: '100vh',
          background: 'rgba(0,0,0,0.5)',
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          zIndex: 999
        }}>
          <div style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
            borderRadius: '12px',
            padding: '24px',
            maxWidth: '650px',
            width: '100%',
            boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)',
            maxHeight: '80vh',
            overflowY: 'auto'
          }}>
            <h3 style={{ fontSize: '18px', fontWeight: 700, marginBottom: '12px', color: 'var(--color-primary)' }}>
              {purpose === 'JOB_WORK' ? 'Receive Goods Back from Job Work' : 'Register Goods Return'}
            </h3>
            <p style={{ fontSize: 'var(--text-small)', color: 'var(--color-text-secondary)', marginBottom: '20px' }}>
              {purpose === 'JOB_WORK'
                ? 'Enter the weight and pieces received back. Any shortfall is booked as process loss and reduces the packet weight.'
                : 'Specify the exact carat weight and number of pieces returned by the client.'}
            </p>

            <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '20px', fontSize: 'var(--text-label)' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--color-border)', textAlign: 'left' }}>
                  <th style={{ padding: '8px 4px' }}>Quality Name</th>
                  <th style={{ padding: '8px 4px', width: '100px' }}>Issued Carats</th>
                  <th style={{ padding: '8px 4px', width: '80px' }}>Issued Pcs</th>
                  <th style={{ padding: '8px 4px', width: '120px' }}>{purpose === 'JOB_WORK' ? 'Received Carats' : 'Returned Carats'}</th>
                  <th style={{ padding: '8px 4px', width: '100px' }}>{purpose === 'JOB_WORK' ? 'Received Pcs' : 'Returned Pcs'}</th>
                  {purpose === 'JOB_WORK' && <th style={{ padding: '8px 4px', width: '90px' }}>Loss (ct)</th>}
                </tr>
              </thead>
              <tbody>
                {returnItems.map((row, idx) => (
                  <tr key={idx} style={{ borderBottom: '1px solid var(--color-border)' }}>
                    <td style={{ padding: '8px 4px', fontWeight: 600 }}>{row.qualityName}</td>
                    <td style={{ padding: '8px 4px' }}>{row.carats.toFixed(3)}</td>
                    <td style={{ padding: '8px 4px' }}>{row.pieces}</td>
                    <td style={{ padding: '4px' }}>
                      <Input
                        type="number"
                        value={row.returnedCarats || ''}
                        onChange={(e) => {
                          const updated = [...returnItems];
                          updated[idx].returnedCarats = Number(e.target.value) || 0;
                          setReturnItems(updated);
                        }}
                      />
                    </td>
                    <td style={{ padding: '4px' }}>
                      <Input
                        type="number"
                        value={row.returnedPieces || ''}
                        onChange={(e) => {
                          const updated = [...returnItems];
                          updated[idx].returnedPieces = Number(e.target.value) || 0;
                          setReturnItems(updated);
                        }}
                      />
                    </td>
                    {purpose === 'JOB_WORK' && (
                      <td style={{ padding: '8px 4px' }}>
                        {row.returnedCarats > 0 ? Math.max(0, row.carats - row.returnedCarats).toFixed(3) : '—'}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button variant="ghost" onClick={() => { setShowStatusModal(false); setTargetStatus(''); }}>
                Cancel
              </Button>
              <Button variant="primary" onClick={() => executeStatusUpdate(targetStatus, returnItems)}>
                Save Returns & Update Status
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
