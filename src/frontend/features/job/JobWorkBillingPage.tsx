import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useActiveCompany } from '../../hooks/useActiveCompany';
import { Button, Badge, DataGrid, Column, Modal, Input, useToast } from '../../components/ui';
import { PrintTemplate } from '../../components/ui/PrintTemplate';
import { 
  Briefcase, Plus, RefreshCw, Info, Edit3
} from 'lucide-react';
import { invokeIpc } from '../../../shared/utils/ipc';

export interface IJobPartyPrint {
  accountName: string;
  city?: string | null;
  stateCode?: string | null;
  gstinNumber?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  mobile?: string | null;
}

export const JOB_SERVICE_LABELS: Record<string, string> = {
  MAKEABLE_TO_POLISH: 'Makeable to Polish',
  ROUGH_TO_4P: 'Rough to 4P',
  ROUGH_TO_POLISH: 'Rough to Polish',
  DIAMOND_CONVERSION: 'Diamond Conversion',
};

// SAC heading for job work on goods owned by someone else (Chapter 99, heading 9988).
const JOB_WORK_SAC = '9988';

const round2 = (n: number) => Math.round(n * 100) / 100;

export type AdditionalCostTarget = 'CLIENT' | 'VENDOR' | 'BOTH';

export interface IAdditionalCost {
  target: AdditionalCostTarget;
  amount: number | string;
  remarks: string;
  applyGst: boolean;
  gstPct: number | string;
}

export interface IJobWorkTicket {
  id: number;
  ticketNumber: string;
  ticketDate: string;
  customerName: string;
  customerId: number;
  subcontractorName: string;
  subcontractorId: number;
  serviceType: 'MAKEABLE_TO_POLISH' | 'ROUGH_TO_4P' | 'ROUGH_TO_POLISH' | 'DIAMOND_CONVERSION';
  inwardRoughCarats: number;
  inwardPieceCount: number;
  outwardPolishedCarats: number | null;
  outwardPieceCount: number | null;
  pieceBreakdown?: Array<{ pieceNumber: number; weight: number }>;
  status: 'IN_PROCESS' | 'COMPLETED' | 'CANCELLED';
  clientBilledRate: number;
  clientBaseTotal: number;
  clientBilledTotal: number;
  contractorExpenseRate: number;
  contractorBaseTotal: number;
  contractorExpenseTotal: number;
  netMarginAmount: number;
  netMarginPct: number;
  transactionCurrency: 'INR' | 'USD';
  exchangeRate: number;
  issueDate: string;
  /** ISO date for prints (issueDate is already formatted dd/mm/yyyy) */
  voucherDateIso: string | null;
  rawVoucherDate?: string;
  narration?: string;
  completionDate?: string;
  stockPacketId?: string;
  gstPct: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  roundOff?: number;
  netAmount?: number;
  /** Client bill incl. GST (posted figure once completed) */
  netClientTotal: number;
  customer: IJobPartyPrint | null;
  subcontractor: IJobPartyPrint | null;
  additionalCostClient: number;
  additionalCostVendor: number;
  additionalCharges?: Array<{
    id?: number;
    chargeTarget: AdditionalCostTarget;
    amount: number;
    remarks: string | null;
    applyGst: boolean;
    gstPct: number;
  }>;
}

export const JobWorkBillingPage: React.FC = () => {
  const navigate = useNavigate();
  const { companyId } = useActiveCompany();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(false);
  const [tickets, setTickets] = useState<IJobWorkTicket[]>([]);
  const [parties, setParties] = useState<Array<{ value: string; label: string }>>([]);
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'IN_PROCESS' | 'COMPLETED'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchInputText, setSearchInputText] = useState('');

  // Debounce search input text -> searchQuery
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchQuery(searchInputText);
    }, 150);
    return () => clearTimeout(timer);
  }, [searchInputText]);

  // Fetch party accounts dropdown
  useEffect(() => {
    if (!companyId) return;
    invokeIpc<any[]>('account:list', { companyId }).then((res) => {
      if (res?.success && Array.isArray(res.data)) {
        const list = res.data.map((a: any) => ({
          value: String(a.id),
          label: `${a.accountName} (${a.accountGroup?.groupName || 'Account'})`,
        }));
        setParties(list);
      }
    }).catch(console.error);
  }, [companyId]);

  // Receive Modal State
  const [receiveModalOpen, setReceiveModalOpen] = useState(false);
  const [selectedTicket, setSelectedTicket] = useState<IJobWorkTicket | null>(null);
  const [outwardPcs, setOutwardPcs] = useState<number | string>(1);
  const [pieceWeights, setPieceWeights] = useState<Array<number | string>>(['']);
  const [completing, setCompleting] = useState(false);
  const [additionalCosts, setAdditionalCosts] = useState<IAdditionalCost[]>([]);
  const [contractorTdsApplicable, setContractorTdsApplicable] = useState<boolean>(false);
  const [contractorTdsRate, setContractorTdsRate] = useState<number | string>(1.0);

  // Edit Modal State
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingTicket, setEditingTicket] = useState<IJobWorkTicket | null>(null);
  const [editCustomerId, setEditCustomerId] = useState<string>('');
  const [editSubcontractorId, setEditSubcontractorId] = useState<string>('');
  const [editVoucherDate, setEditVoucherDate] = useState<string>('');
  const [editServiceType, setEditServiceType] = useState<string>('DIAMOND_CONVERSION');
  const [editCurrency, setEditCurrency] = useState<'INR' | 'USD'>('INR');
  const [editExchangeRate, setEditExchangeRate] = useState<number | string>(83.50);
  const [editInwardRoughCarats, setEditInwardRoughCarats] = useState<number | string>(0);
  const [editInwardPieceCount, setEditInwardPieceCount] = useState<number | string>(1);
  const [editClientBilledRate, setEditClientBilledRate] = useState<number | string>(0);
  const [editContractorExpenseRate, setEditContractorExpenseRate] = useState<number | string>(0);
  const [editGstRate, setEditGstRate] = useState<number | string>(0);
  const [editNarration, setEditNarration] = useState<string>('');
  const [editOutwardCarats, setEditOutwardCarats] = useState<number | string>('');
  const [editOutwardPieces, setEditOutwardPieces] = useState<number | string>('');
  const [editAdditionalCosts, setEditAdditionalCosts] = useState<IAdditionalCost[]>([]);
  const [editContractorTdsApplicable, setEditContractorTdsApplicable] = useState<boolean>(false);
  const [editContractorTdsRate, setEditContractorTdsRate] = useState<number | string>(1.0);
  const [savingEdit, setSavingEdit] = useState(false);

  // DIAMO Standard Print Template State
  const [printData, setPrintData] = useState<any | null>(null);
  const [printConfig, setPrintConfig] = useState<any | null>(null);

  // Fetch register
  const fetchTickets = useCallback(async () => {
    if (!companyId) return;
    setLoading(true);
    try {
      // Fetch vouchers via Electron IPC
      const res = await invokeIpc<any[]>('job:list', { companyId, jobType: 'JOB_INCOME' });
      if (res?.success && Array.isArray(res.data)) {
        const mapped: IJobWorkTicket[] = res.data.map((v: any) => {
          const isCompleted = v.status === 'POSTED' || v.status === 'CLOSED';
          const isCancelled = v.status === 'CANCELLED';

          // Read actual DB fields from unified schema
          const inCarats = Number(v.inwardRoughCarats || v.totalCarats || 0);
          const inPcs = Number(v.inwardPieceCount) || (v.items?.[0]?.pieces || 1);
          const clientRate = Number(v.clientBilledRate) || Number(v.items?.[0]?.rate || 0);
          const contractorRate = Number(v.contractorExpenseRate) || 0;
          const toParty = (a: any): IJobPartyPrint | null => a ? {
            accountName: a.accountName,
            city: a.city ?? null,
            stateCode: a.stateCode ?? null,
            gstinNumber: a.gstinNumber ?? null,
            addressLine1: a.addressLine1 ?? null,
            addressLine2: a.addressLine2 ?? null,
            mobile: a.mobile ?? null,
          } : null;
          const charges: any[] = v.additionalCharges || [];
          const addlClientTotal = charges
            .filter((c: any) => c.chargeTarget === 'CLIENT' || c.chargeTarget === 'BOTH')
            .reduce((s: number, c: any) => s + Number(c.amount || 0), 0);
          const addlVendorTotal = charges
            .filter((c: any) => c.chargeTarget === 'VENDOR' || c.chargeTarget === 'BOTH')
            .reduce((s: number, c: any) => s + Number(c.amount || 0), 0);

          let addlVendorGst = 0;
          for (const c of charges.filter((c: any) => c.chargeTarget === 'VENDOR' || c.chargeTarget === 'BOTH')) {
            if (c.applyGst !== false) {
              const r = Number(c.gstPct ?? v.gstRate ?? 0);
              if (r > 0) addlVendorGst += (Number(c.amount || 0) * r) / 100;
            }
          }

          const baseClient = round2((inCarats * clientRate) || Number(v.totalAmount));
          const baseContractor = round2((inCarats * contractorRate) || Number(v.contractorExpenseTotal));
          const clientTotal = round2(baseClient + addlClientTotal);
          const contractorTotal = round2(baseContractor + addlVendorTotal + addlVendorGst);
          // Vendor GST on extras is input tax credit, so it is not part of the margin.
          const margin = round2(clientTotal - (contractorTotal - addlVendorGst));
          const cgst = Number(v.cgstAmount) || 0;
          const sgst = Number(v.sgstAmount) || 0;
          const igst = Number(v.igstAmount) || 0;
          const netClient = isCompleted && Number(v.netAmount) > 0 ? Number(v.netAmount) : round2(clientTotal + cgst + sgst + igst);

          // Read actual outward fields (only populated after Stage 2 completion)
          const outCarats = isCompleted ? Number(v.outwardPolishedCarats || 0) : null;
          const outPcs = isCompleted ? Number(v.outwardPieceCount || 0) : null;

          return {
            id: v.id,
            ticketNumber: v.voucherNumber || `JW-${v.id}`,
            ticketDate: v.voucherDate ? new Date(v.voucherDate).toLocaleDateString('en-IN') : '—',
            issueDate: v.voucherDate ? new Date(v.voucherDate).toLocaleDateString('en-IN') : '—',
            voucherDateIso: v.voucherDate ? new Date(v.voucherDate).toISOString() : null,
            rawVoucherDate: v.voucherDate ? new Date(v.voucherDate).toISOString().split('T')[0] : '',
            narration: v.narration || '',
            customerName: v.party?.accountName || '—',
            customerId: v.partyId,
            subcontractorName: v.subcontractorParty?.accountName || '—',
            subcontractorId: v.subcontractorPartyId || 0,
            serviceType: (v.serviceType || 'DIAMOND_CONVERSION') as IJobWorkTicket['serviceType'],
            inwardRoughCarats: inCarats,
            inwardPieceCount: inPcs,
            outwardPolishedCarats: outCarats,
            outwardPieceCount: outPcs,
            status: isCancelled ? 'CANCELLED' : isCompleted ? 'COMPLETED' : 'IN_PROCESS',
            clientBilledRate: clientRate,
            clientBaseTotal: baseClient,
            clientBilledTotal: clientTotal,
            contractorExpenseRate: contractorRate,
            contractorBaseTotal: baseContractor,
            contractorExpenseTotal: contractorTotal,
            netMarginAmount: margin,
            netMarginPct: clientTotal > 0 ? (margin / clientTotal) * 100 : 0,
            transactionCurrency: (v.transactionCurrency || 'INR') as 'INR' | 'USD',
            exchangeRate: Number(v.exchangeRate) || 0,
            gstPct: Number(v.gstRate || 0),
            cgstAmount: cgst,
            sgstAmount: sgst,
            igstAmount: igst,
            roundOff: Number(v.roundOff || 0),
            netAmount: Number(v.netAmount || 0),
            netClientTotal: netClient,
            customer: toParty(v.party),
            subcontractor: toParty(v.subcontractorParty),
            additionalCostClient: addlClientTotal,
            additionalCostVendor: addlVendorTotal,
            additionalCharges: charges,
          };
        });
        setTickets(mapped);
      }
    } catch (err) {
      console.error('Failed to fetch jobwork register:', err);
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    fetchTickets();
  }, [fetchTickets]);

  // Compute telemetry summary memoized (dual currency INR & USD)
  const { 
    totalBilledInr, totalBilledUsd, 
    totalNetBilledInr, totalNetBilledUsd,
    totalExpenseInr, totalExpenseUsd, 
    netCommissionInr, netCommissionUsd, 
    pendingCount 
  } = React.useMemo(() => {
    let billedInr = 0;
    let billedUsd = 0;
    let netBilledInr = 0;
    let netBilledUsd = 0;
    let expInr = 0;
    let expUsd = 0;
    let count = 0;

    let commInr = 0;
    let commUsd = 0;

    // Only completed tickets are billed (posted). Billed = taxable value (incl. extra
    // charges); net = bill incl. GST. Margin is on the taxable value (GST is not income).
    tickets.forEach((t) => {
      if (t.status === 'IN_PROCESS') {
        count += 1;
      }
      if (t.status !== 'COMPLETED') return;
      const isUsd = t.transactionCurrency === 'USD';
      if (isUsd) {
        billedUsd += t.clientBilledTotal;
        netBilledUsd += t.netClientTotal;
        expUsd += t.clientBilledTotal - t.netMarginAmount; // cost excl. vendor GST (input credit)
        commUsd += t.netMarginAmount;
      } else {
        billedInr += t.clientBilledTotal;
        netBilledInr += t.netClientTotal;
        expInr += t.clientBilledTotal - t.netMarginAmount; // cost excl. vendor GST (input credit)
        commInr += t.netMarginAmount;
      }
    });

    billedInr = round2(billedInr);
    billedUsd = round2(billedUsd);
    netBilledInr = round2(netBilledInr);
    netBilledUsd = round2(netBilledUsd);
    expInr = round2(expInr);
    expUsd = round2(expUsd);
    commInr = round2(commInr);
    commUsd = round2(commUsd);

    return {
      totalBilledInr: billedInr,
      totalBilledUsd: billedUsd,
      totalNetBilledInr: netBilledInr,
      totalNetBilledUsd: netBilledUsd,
      totalExpenseInr: expInr,
      totalExpenseUsd: expUsd,
      netCommissionInr: commInr,
      netCommissionUsd: commUsd,
      pendingCount: count,
    };
  }, [tickets]);

  // Filtered tickets based on search & tab
  const filteredTickets = React.useMemo(() => {
    return tickets.filter((t) => {
      const matchesStatus =
        statusFilter === 'ALL' ||
        (statusFilter === 'IN_PROCESS' && t.status === 'IN_PROCESS') ||
        (statusFilter === 'COMPLETED' && t.status === 'COMPLETED');

      const q = searchQuery.trim().toLowerCase();
      const matchesSearch =
        !q ||
        t.ticketNumber.toLowerCase().includes(q) ||
        t.customerName.toLowerCase().includes(q) ||
        t.subcontractorName.toLowerCase().includes(q);

      return matchesStatus && matchesSearch;
    });
  }, [tickets, statusFilter, searchQuery]);

  // Handle Receive Modal open
  const openReceiveModal = (ticket: IJobWorkTicket) => {
    setSelectedTicket(ticket);
    setOutwardPcs(1);
    setPieceWeights(['']);
    setAdditionalCosts([]);
    setContractorTdsApplicable(Boolean((ticket as any).contractorTdsApplicable));
    setContractorTdsRate((ticket as any).contractorTdsRate !== null && (ticket as any).contractorTdsRate !== undefined ? Number((ticket as any).contractorTdsRate) : 1.0);
    setReceiveModalOpen(true);
  };

  // Handle Piece Count change
  const handlePcsChange = (raw: string | number) => {
    if (raw === '' || raw === undefined) {
      setOutwardPcs('');
      setPieceWeights([]);
      return;
    }
    const parsed = parseInt(String(raw), 10);
    const val = isNaN(parsed) ? 0 : Math.max(0, parsed);
    setOutwardPcs(val);
    setPieceWeights(prev => {
      const next = [...prev];
      if (val > next.length) {
        while (next.length < val) next.push('');
      } else {
        next.length = val;
      }
      return next;
    });
  };

  // Complete & Bill Jobwork — calls backend to post 4-way GL entries in MySQL
  const handleCompleteJob = async () => {
    if (!selectedTicket || !companyId || completing) return;

    const numericPcs = Number(outwardPcs) || 0;
    if (numericPcs <= 0) {
      showToast('Resulting converted diamond pieces must be at least 1 to complete job', 'error');
      return;
    }

    // Strict validation: every piece must have weight > 0
    for (let i = 0; i < pieceWeights.length; i++) {
      const w = parseFloat(String(pieceWeights[i] || 0));
      if (isNaN(w) || w <= 0) {
        showToast(`Please enter a valid carat weight (> 0) for Piece #${i + 1}`, 'error');
        return;
      }
    }

    const numericWeights = pieceWeights.map(w => parseFloat(String(w)) || 0);
    const totalOutwardWt = numericWeights.reduce((s, w) => s + w, 0);

    if (totalOutwardWt <= 0) {
      showToast('Please enter valid outward carat weights (> 0)', 'error');
      return;
    }

    setCompleting(true);
    try {
      showToast('Posting Converted Jobwork Invoice & 4-Way General Ledger entries...', 'info');

      // Prepare additional costs
      const validAdditionalCosts = additionalCosts
        .filter(c => parseFloat(String(c.amount)) > 0)
        .map(c => ({
          target: c.target,
          amount: parseFloat(String(c.amount)),
          remarks: c.remarks ? c.remarks.trim() : '',
          applyGst: c.applyGst,
          gstPct: c.applyGst ? (parseFloat(String(c.gstPct)) || 0) : 0,
        }));
      
      // Call backend to post 4-Way GL entries to MySQL
      const res = await invokeIpc<any>('job:receive-bill', {
        companyId,
        id: selectedTicket.id,
        data: {
          outwardPolishedCarats: totalOutwardWt,
          outwardPieceCount: numericPcs,
          pieceWeights: numericWeights,
          additionalCosts: validAdditionalCosts,
          contractorTdsApplicable,
          contractorTdsRate: Number(contractorTdsRate) || 0,
          contractorTdsSection: '194C',
        },
      });

      if (res?.success) {
        // Refresh list from DB after successful GL posting
        await fetchTickets();
        setReceiveModalOpen(false);
        showToast('✅ Jobwork Completed! Customer Receivable & Contractor Payable posted to GL.', 'success');
      } else {
        showToast(`Failed: ${res?.error || 'Unknown error'}`, 'error');
      }
    } catch (err) {
      showToast(`Failed to complete jobwork billing: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error');
    } finally {
      setCompleting(false);
    }
  };

  // Open Edit Modal for any ticket (In Process or Completed)
  const openEditModal = (ticket: IJobWorkTicket) => {
    setEditingTicket(ticket);
    setEditCustomerId(String(ticket.customerId || ''));
    setEditSubcontractorId(String(ticket.subcontractorId || ''));
    setEditVoucherDate(ticket.rawVoucherDate || new Date().toISOString().split('T')[0]);
    setEditServiceType(ticket.serviceType || 'DIAMOND_CONVERSION');
    setEditCurrency(ticket.transactionCurrency || 'INR');
    setEditExchangeRate(ticket.exchangeRate || 83.50);
    setEditInwardRoughCarats(ticket.inwardRoughCarats || 0);
    setEditInwardPieceCount(ticket.inwardPieceCount || 1);
    setEditClientBilledRate(ticket.clientBilledRate || 0);
    setEditContractorExpenseRate(ticket.contractorExpenseRate || 0);
    setEditGstRate(ticket.gstPct || 0);
    setEditNarration(ticket.narration || '');
    setEditOutwardCarats(ticket.outwardPolishedCarats !== null ? ticket.outwardPolishedCarats : '');
    setEditOutwardPieces(ticket.outwardPieceCount !== null ? ticket.outwardPieceCount : '');

    if (ticket.additionalCharges && ticket.additionalCharges.length > 0) {
      setEditAdditionalCosts(
        ticket.additionalCharges.map(c => ({
          target: c.chargeTarget,
          amount: c.amount,
          remarks: c.remarks || '',
          applyGst: c.applyGst !== false,
          gstPct: c.gstPct,
        }))
      );
    } else {
      setEditAdditionalCosts([]);
    }
    setEditContractorTdsApplicable(Boolean((ticket as any).contractorTdsApplicable));
    setEditContractorTdsRate((ticket as any).contractorTdsRate !== null && (ticket as any).contractorTdsRate !== undefined ? Number((ticket as any).contractorTdsRate) : 1.0);
    setEditModalOpen(true);
  };

  // Live financial preview calculation in Edit Modal
  const editCalculations = React.useMemo(() => {
    const inCts = Number(editInwardRoughCarats) || 0;
    const clientRate = Number(editClientBilledRate) || 0;
    const contractorRate = Number(editContractorExpenseRate) || 0;
    const gstPct = Number(editGstRate) || 0;

    const baseClientTotal = inCts * clientRate;
    const baseContractorTotal = inCts * contractorRate;

    const clientExtras = editAdditionalCosts.filter(c => c.target === 'CLIENT' || c.target === 'BOTH');
    const vendorExtras = editAdditionalCosts.filter(c => c.target === 'VENDOR' || c.target === 'BOTH');

    const additionalClientTotal = clientExtras.reduce((s, c) => s + (Number(c.amount) || 0), 0);
    const additionalVendorTotal = vendorExtras.reduce((s, c) => s + (Number(c.amount) || 0), 0);

    let mainGstAmount = 0;
    if (gstPct > 0) {
      mainGstAmount = (baseClientTotal * gstPct) / 100;
    }

    let additionalClientGst = 0;
    for (const c of clientExtras) {
      if (c.applyGst !== false) {
        const r = Number(c.gstPct ?? gstPct);
        if (r > 0) additionalClientGst += ((Number(c.amount) || 0) * r) / 100;
      }
    }

    let additionalVendorGst = 0;
    for (const c of vendorExtras) {
      if (c.applyGst !== false) {
        const r = Number(c.gstPct ?? gstPct);
        if (r > 0) additionalVendorGst += ((Number(c.amount) || 0) * r) / 100;
      }
    }

    const totalClientGst = mainGstAmount + additionalClientGst;
    const adjustedClientTotal = baseClientTotal + additionalClientTotal;
    const rawNetClientTotal = adjustedClientTotal + totalClientGst;
    const netClientTotal = Math.round(rawNetClientTotal);
    const clientRoundOff = Math.round((netClientTotal - rawNetClientTotal) * 100) / 100;

    const rawContractorTotal = baseContractorTotal + additionalVendorTotal + additionalVendorGst;
    const contractorBaseTaxable = baseContractorTotal + additionalVendorTotal;
    const contractorTdsAmount = editContractorTdsApplicable && Number(editContractorTdsRate) > 0
      ? Math.round(((contractorBaseTaxable * Number(editContractorTdsRate)) / 100) * 100) / 100
      : 0;
    const netContractorPayable = Math.round(rawContractorTotal - contractorTdsAmount);
    const vendorRoundOff = Math.round((netContractorPayable - (rawContractorTotal - contractorTdsAmount)) * 100) / 100;

    // Margin is earned on the taxable values: GST collected or paid and TDS withheld
    // are not income or cost (same basis as the register and the receive dialog).
    const netMarginAmount = Math.round((adjustedClientTotal - contractorBaseTaxable) * 100) / 100;
    const marginBasis = adjustedClientTotal;
    const netMarginPct = marginBasis > 0 ? (netMarginAmount / marginBasis) * 100 : 0;

    const currSym = editCurrency === 'USD' ? '$' : '₹';

    return {
      baseClientTotal,
      baseContractorTotal,
      additionalClientTotal,
      additionalVendorTotal,
      mainGstAmount,
      additionalClientGst,
      totalClientGst,
      rawNetClientTotal,
      netClientTotal,
      clientRoundOff,
      rawContractorTotal,
      adjustedContractorTotal: netContractorPayable,
      contractorTdsAmount,
      netContractorPayable,
      vendorRoundOff,
      netMarginAmount,
      netMarginPct,
      currSym,
    };
  }, [
    editInwardRoughCarats,
    editClientBilledRate,
    editContractorExpenseRate,
    editGstRate,
    editAdditionalCosts,
    editCurrency,
    editingTicket?.status,
    editContractorTdsApplicable,
    editContractorTdsRate,
  ]);

  // Save changes handler for Edit Modal
  const handleSaveEdit = async () => {
    if (!editingTicket || !companyId) return;

    if (!editCustomerId) {
      showToast('Please select a Customer / Party', 'error');
      return;
    }
    if (Number(editInwardRoughCarats) <= 0) {
      showToast('Inward rough carats must be greater than 0', 'error');
      return;
    }

    const isCompleted = editingTicket.status === 'COMPLETED';

    if (isCompleted) {
      if (editOutwardCarats === '' || Number(editOutwardCarats) < 0) {
        showToast('Please specify valid outward polished carats (>= 0)', 'error');
        return;
      }
    }

    setSavingEdit(true);
    try {
      showToast(
        isCompleted
          ? 'Updating Job Work & Synchronizing General Ledger & Payment Due...'
          : 'Updating Job Work Ticket...',
        'info'
      );

      const validAdditionalCosts = editAdditionalCosts
        .filter(c => parseFloat(String(c.amount)) > 0)
        .map(c => ({
          target: c.target,
          amount: parseFloat(String(c.amount)),
          remarks: c.remarks ? c.remarks.trim() : '',
          applyGst: c.applyGst,
          gstPct: c.applyGst ? (parseFloat(String(c.gstPct)) || 0) : 0,
        }));

      const payloadData: Record<string, any> = {
        partyId: Number(editCustomerId),
        subcontractorPartyId: editSubcontractorId ? Number(editSubcontractorId) : null,
        voucherDate: editVoucherDate,
        serviceType: editServiceType,
        inwardRoughCarats: Number(editInwardRoughCarats),
        inwardPieceCount: Number(editInwardPieceCount) || 1,
        clientBilledRate: Number(editClientBilledRate) || 0,
        contractorExpenseRate: Number(editContractorExpenseRate) || 0,
        gstRate: Number(editGstRate) || 0,
        transactionCurrency: editCurrency,
        exchangeRate: Number(editExchangeRate) || 1.0,
        narration: editNarration,
      };

      if (isCompleted) {
        payloadData.outwardPolishedCarats = Number(editOutwardCarats);
        payloadData.outwardPieceCount = Number(editOutwardPieces) || 1;
        payloadData.additionalCosts = validAdditionalCosts;
        payloadData.contractorTdsApplicable = editContractorTdsApplicable;
        payloadData.contractorTdsRate = Number(editContractorTdsRate) || 0;
        payloadData.contractorTdsSection = '194C';
        payloadData.contractorTdsAmount = editCalculations.contractorTdsAmount;
      }

      const res = await invokeIpc<any>('job:update-unified', {
        companyId,
        id: editingTicket.id,
        data: payloadData,
      });

      if (res?.success) {
        showToast(
          isCompleted
            ? '✅ Job Work updated! General Ledger & Payment Due successfully synchronized.'
            : '✅ Job Work Ticket updated successfully!',
          'success'
        );
        setEditModalOpen(false);
        await fetchTickets();
      } else {
        showToast(`Failed to update: ${res?.error || 'Unknown error'}`, 'error');
      }
    } catch (err: any) {
      showToast(`Error: ${err?.message || 'Failed to update job work ticket'}`, 'error');
    } finally {
      setSavingEdit(false);
    }
  };

  // Handle Cancel / Reverse Jobwork Ticket
  const handleCancelTicket = async (ticketId: number, ticketNum: string) => {
    if (!companyId) return;
    if (!window.confirm(`Are you sure you want to cancel Jobwork Ticket ${ticketNum}? This will reverse all posted GL entries and outstanding bills.`)) return;

    try {
      showToast(`Cancelling Jobwork Ticket ${ticketNum}...`, 'info');
      const res = await invokeIpc<any>('job:cancel', { companyId, id: ticketId });
      if (res?.success) {
        showToast(`✅ Jobwork Ticket ${ticketNum} cancelled and postings reversed!`, 'success');
        await fetchTickets();
      } else {
        showToast(`Failed: ${res?.error || 'Unknown error'}`, 'error');
      }
    } catch (err) {
      showToast('Failed to cancel jobwork ticket', 'error');
    }
  };

  const describeTicket = (ticket: IJobWorkTicket) => {
    let itemDesc = `Job work: ${JOB_SERVICE_LABELS[ticket.serviceType] || ticket.serviceType}`;
    if (ticket.outwardPolishedCarats !== null) {
      itemDesc += ` (Outward: ${ticket.outwardPolishedCarats.toFixed(3)} Cts in ${ticket.outwardPieceCount || 1} Pcs | Inward: ${ticket.inwardRoughCarats.toFixed(3)} Cts / ${ticket.inwardPieceCount} Pc)`;
    } else {
      itemDesc += ` (Inward: ${ticket.inwardRoughCarats.toFixed(3)} Cts / ${ticket.inwardPieceCount} Pc)`;
    }
    return itemDesc;
  };

  const loadPrintConfig = async (voucherType: 'JOB_INCOME' | 'JOB_EXPENSE') => {
    if (!companyId) return;
    try {
      const res = await invokeIpc<any>('print:get-template-config', { companyId, voucherType });
      setPrintConfig(res?.success && res?.data ? res.data : null);
    } catch (e) {
      setPrintConfig(null);
    }
  };

  /** Rate is passed only for USD tickets, and only the ticket's own rate. */
  const currencyFields = (ticket: IJobWorkTicket, amount: number) => (
    ticket.transactionCurrency === 'USD' && ticket.exchangeRate > 0
      ? { transactionCurrency: 'USD', exchangeRate: ticket.exchangeRate, totalAmountAlt: round2(amount * ticket.exchangeRate) }
      : { transactionCurrency: ticket.transactionCurrency }
  );

  // Client bill: billed to the customer, with the customer's own GSTIN / address and the posted GST
  const handlePrintClientBill = async (ticket: IJobWorkTicket) => {
    await loadPrintConfig('JOB_INCOME');
    const currSym = ticket.transactionCurrency === 'USD' ? '$' : '₹';
    const isCompleted = ticket.status === 'COMPLETED';
    const itemDesc = describeTicket(ticket);

    const clientExtras = (ticket.additionalCharges || []).filter(
      c => c.chargeTarget === 'CLIENT' || c.chargeTarget === 'BOTH',
    );
    const baseClientAmount = ticket.clientBaseTotal;
    // An estimate carries no tax; GST is shown only once the ticket is completed and posted.
    const mainGstPct = isCompleted ? Number(ticket.gstPct || 0) : 0;
    const mainGstAmt = mainGstPct > 0 ? round2((baseClientAmount * mainGstPct) / 100) : 0;
    const mainTotalWithGst = round2(baseClientAmount + mainGstAmt);

    const items: any[] = [
      {
        qualityName: `${itemDesc}${mainGstPct > 0 ? ` (GST ${mainGstPct}%: +${currSym}${mainGstAmt.toFixed(2)})` : ''}`,
        description: mainGstPct > 0
          ? `Base Price: ${currSym}${baseClientAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })} | GST Rate: ${mainGstPct}% (+${currSym}${mainGstAmt.toLocaleString('en-IN', { minimumFractionDigits: 2 })}) | Total with GST: ${currSym}${mainTotalWithGst.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`
          : undefined,
        hsnCode: JOB_WORK_SAC,
        carats: ticket.inwardRoughCarats, // Actual original carats given by Party
        pieces: ticket.inwardPieceCount,  // Actual original pieces given by Party
        rate: ticket.clientBilledRate,
        amount: baseClientAmount,
        gstPct: mainGstPct,
      }
    ];

    for (const extra of clientExtras) {
      const extraAmt = Number(extra.amount || 0);
      const applyGst = isCompleted && extra.applyGst !== false;
      const extraGstPct = applyGst ? Number(extra.gstPct ?? ticket.gstPct ?? 0) : 0;
      const extraGstAmt = extraGstPct > 0 ? round2((extraAmt * extraGstPct) / 100) : 0;
      const extraTotalWithGst = round2(extraAmt + extraGstAmt);

      const gstLabel = (applyGst && extraGstPct > 0)
        ? ` (Base: ${currSym}${extraAmt.toFixed(2)} | GST ${extraGstPct}%: +${currSym}${extraGstAmt.toFixed(2)} | Total: ${currSym}${extraTotalWithGst.toFixed(2)})`
        : (isCompleted ? ` (Base: ${currSym}${extraAmt.toFixed(2)} | GST Exempt)` : '');

      items.push({
        qualityName: `Additional Charge: ${extra.remarks || 'Extra Cost'}${gstLabel}`,
        description: (applyGst && extraGstPct > 0)
          ? `Base Price: ${currSym}${extraAmt.toFixed(2)} | GST Rate: ${extraGstPct}% (+${currSym}${extraGstAmt.toFixed(2)}) | Total with GST: ${currSym}${extraTotalWithGst.toFixed(2)}`
          : undefined,
        carats: 0,
        pieces: 0,
        rate: extraAmt,
        amount: extraAmt,
        gstPct: extraGstPct,
      });
    }

    // Gross = taxable value incl. extra charges. Completed tickets print the posted
    // GST split / round-off / net so the print always matches the ledger.
    const totalGross = ticket.clientBilledTotal;
    const net = isCompleted ? ticket.netClientTotal : ticket.clientBilledTotal;

    setPrintData({
      invoiceType: isCompleted ? 'JOB WORK TAX INVOICE' : 'JOB WORK ESTIMATE (NOT A TAX INVOICE)',
      voucherNumber: ticket.ticketNumber,
      voucherDate: ticket.voucherDateIso,
      party: ticket.customer,
      items,
      // Tax figures (same field names as sale invoices) for the print tax block
      totalGrossAmount: totalGross,
      gstRate: ticket.gstPct,
      totalCgst: isCompleted ? ticket.cgstAmount : 0,
      totalSgst: isCompleted ? ticket.sgstAmount : 0,
      totalIgst: isCompleted ? ticket.igstAmount : 0,
      roundOff: isCompleted ? Number(ticket.roundOff || 0) : 0,
      netAmount: net,
      ...currencyFields(ticket, net),
    });
  };

  // Vendor slip: issued to the subcontractor, with the subcontractor's own GSTIN / address
  const handlePrintVendorSlip = async (ticket: IJobWorkTicket) => {
    await loadPrintConfig('JOB_EXPENSE');
    const currSym = ticket.transactionCurrency === 'USD' ? '$' : '₹';
    const itemDesc = describeTicket(ticket);

    const vendorExtras = (ticket.additionalCharges || []).filter(
      c => c.chargeTarget === 'VENDOR' || c.chargeTarget === 'BOTH',
    );
    const baseVendorAmount = ticket.contractorBaseTotal;

    const vendorItems: any[] = [
      {
        qualityName: itemDesc,
        hsnCode: JOB_WORK_SAC,
        carats: ticket.inwardRoughCarats, // Actual original carats given by Party
        pieces: ticket.inwardPieceCount,  // Actual original pieces given by Party
        rate: ticket.contractorExpenseRate,
        amount: baseVendorAmount,
      }
    ];

    let totalVendorExtraGst = 0;
    for (const extra of vendorExtras) {
      const extraAmt = Number(extra.amount || 0);
      const applyGst = extra.applyGst !== false;
      const extraGstPct = applyGst ? Number(extra.gstPct ?? ticket.gstPct ?? 0) : 0;
      const extraGstAmt = extraGstPct > 0 ? round2((extraAmt * extraGstPct) / 100) : 0;
      totalVendorExtraGst += extraGstAmt;
      const extraTotalWithGst = round2(extraAmt + extraGstAmt);

      const gstLabel = (applyGst && extraGstPct > 0)
        ? ` (Base: ${currSym}${extraAmt.toFixed(2)} | GST ${extraGstPct}%: +${currSym}${extraGstAmt.toFixed(2)} | Total: ${currSym}${extraTotalWithGst.toFixed(2)})`
        : ` (Base: ${currSym}${extraAmt.toFixed(2)} | GST Exempt)`;

      vendorItems.push({
        qualityName: `Additional Charge: ${extra.remarks || 'Extra Cost'}${gstLabel}`,
        description: (applyGst && extraGstPct > 0)
          ? `Base Price: ${currSym}${extraAmt.toFixed(2)} | GST Rate: ${extraGstPct}% (+${currSym}${extraGstAmt.toFixed(2)}) | Total with GST: ${currSym}${extraTotalWithGst.toFixed(2)}`
          : undefined,
        carats: 0,
        pieces: 0,
        rate: extraAmt,
        amount: extraAmt,
        gstPct: extraGstPct,
      });
    }

    const vendorGrossTotal = round2(baseVendorAmount + vendorExtras.reduce((s, c) => s + Number(c.amount || 0), 0));
    let vendorCgst = 0;
    let vendorSgst = 0;
    if (totalVendorExtraGst > 0) {
      vendorCgst = round2(totalVendorExtraGst / 2);
      vendorSgst = round2(totalVendorExtraGst / 2);
    }
    const rawVendorNet = vendorGrossTotal + vendorCgst + vendorSgst;
    const vendorNetTotal = Math.round(rawVendorNet);
    const vendorRoundOff = round2(vendorNetTotal - rawVendorNet);

    setPrintData({
      invoiceType: 'JOB WORK ORDER (SUBCONTRACTOR COPY)',
      voucherNumber: ticket.ticketNumber,
      voucherDate: ticket.voucherDateIso,
      party: ticket.subcontractor,
      items: vendorItems,
      totalGrossAmount: vendorGrossTotal,
      totalCgst: vendorCgst,
      totalSgst: vendorSgst,
      totalIgst: 0,
      roundOff: vendorRoundOff,
      netAmount: vendorNetTotal,
      ...currencyFields(ticket, vendorNetTotal),
    });
  };

  const columns: Column<any>[] = React.useMemo(() => [
    {
      key: 'ticketNumber',
      header: 'TICKET #',
      render: (row) => (
        <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: '#0284c7' }}>
          {row.ticketNumber}
        </span>
      ),
    },
    {
      key: 'ticketDate',
      header: 'DATE',
      render: (row) => <span>{row.issueDate}</span>,
    },
    {
      key: 'customerName',
      header: 'CLIENT & SUBCONTRACTOR',
      render: (row) => (
        <div>
          <div style={{ fontWeight: 700, color: 'var(--color-text-primary)' }}>{row.customerName}</div>
          <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
            Subcontractor: <strong>{row.subcontractorName}</strong>
          </div>
        </div>
      ),
    },
    {
      key: 'serviceType',
      header: 'SERVICE',
      render: (row) => <Badge variant="info">{JOB_SERVICE_LABELS[row.serviceType] || row.serviceType}</Badge>,
    },
    {
      key: 'inwardRoughCarats',
      header: 'INWARD ROUGH',
      render: (row) => (
        <div>
          <span style={{ fontWeight: 600 }}>{row.inwardRoughCarats.toFixed(3)} Cts</span>
          <span style={{ display: 'block', fontSize: '11px', color: 'var(--color-text-secondary)' }}>
            {row.inwardPieceCount} Pc Rough
          </span>
        </div>
      ),
    },
    {
      key: 'outwardPolishedCarats',
      header: 'OUTWARD POLISHED',
      render: (row) => {
        if (row.status === 'CANCELLED') {
          return <Badge variant="danger">Cancelled</Badge>;
        }
        if (row.status === 'IN_PROCESS' || row.outwardPolishedCarats === null) {
          return <span style={{ opacity: 0.5, fontStyle: 'italic', fontSize: '12px' }}>Processing...</span>;
        }
        return (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <span style={{ fontWeight: 700, color: '#047857' }}>{row.outwardPolishedCarats.toFixed(3)} Cts ({row.outwardPieceCount} Pcs)</span>
          </div>
        );
      },
    },
    {
      key: 'status',
      header: 'STATUS',
      render: (row) => {
        if (row.status === 'CANCELLED') return <Badge variant="danger">Cancelled</Badge>;
        if (row.status === 'COMPLETED') return <Badge variant="success">Completed</Badge>;
        return <Badge variant="warning">In Process</Badge>;
      },
    },
    {
      key: 'financialMargin',
      header: 'FINANCIAL MARGIN',
      render: (row) => {
        const sym = row.transactionCurrency === 'USD' ? '$' : '₹';
        const hasExtraClient = row.additionalCostClient > 0;
        const hasExtraVendor = row.additionalCostVendor > 0;
        const hasGst = row.netAmount > 0 && row.netAmount !== row.clientBilledTotal;

        return (
          <div style={{ lineHeight: 1.4 }}>
            {hasExtraClient ? (
              <div>
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                  Base: <strong>{sym}{row.clientBaseTotal.toLocaleString('en-IN')}</strong>
                </div>
                <div style={{ fontSize: '10px', color: '#6366f1' }}>
                  + Extra: <strong>{sym}{row.additionalCostClient.toLocaleString('en-IN')}</strong>
                </div>
                <div style={{ fontSize: '11px', color: 'var(--color-text-primary)', fontWeight: 600 }}>
                  Total Taxable: <strong>{sym}{row.clientBilledTotal.toLocaleString('en-IN')}</strong>
                  {hasGst && (
                    <span style={{ fontSize: '10px', color: '#047857', marginLeft: '4px', fontWeight: 600 }}>
                      (Net: {sym}{row.netAmount.toLocaleString('en-IN')})
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                Client: <strong>{sym}{row.clientBilledTotal.toLocaleString('en-IN')}</strong>
                {hasGst && (
                  <span style={{ fontSize: '10px', color: '#047857', marginLeft: '4px', fontWeight: 600 }}>
                    (Net: {sym}{row.netAmount.toLocaleString('en-IN')})
                  </span>
                )}
              </div>
            )}

            {hasExtraVendor ? (
              <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                Factory: <strong>{sym}{row.contractorExpenseTotal.toLocaleString('en-IN')}</strong>
                <span style={{ fontSize: '10px', color: '#d97706', marginLeft: '4px' }}>
                  (Base: {sym}{row.contractorBaseTotal.toLocaleString('en-IN')} + Extra: {sym}{row.additionalCostVendor.toLocaleString('en-IN')})
                </span>
              </div>
            ) : (
              <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                Factory: <strong>{sym}{row.contractorExpenseTotal.toLocaleString('en-IN')}</strong>
              </div>
            )}

            <div style={{ fontSize: '12px', fontWeight: 700, color: '#16a34a', marginTop: '3px', borderTop: '1px dashed var(--color-border)', paddingTop: '2px' }}>
              Net Profit: {sym}{row.netMarginAmount.toLocaleString('en-IN')} ({row.netMarginPct.toFixed(0)}%)
            </div>
          </div>
        );
      },
    },
    {
      key: 'actions',
      header: 'ACTION',
      render: (row) => (
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          {row.status === 'IN_PROCESS' && (
            <Button size="sm" variant="primary" onClick={() => openReceiveModal(row)}>
              Receive & Bill
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => handlePrintClientBill(row)}>
            📄 Client Bill
          </Button>
          <Button size="sm" variant="secondary" onClick={() => handlePrintVendorSlip(row)}>
            🏭 Vendor Slip
          </Button>
          {row.status !== 'CANCELLED' && (
            <Button size="sm" variant="secondary" onClick={() => openEditModal(row)}>
              <Edit3 size={13} style={{ marginRight: '3px' }} /> Edit
            </Button>
          )}
          {row.status === 'IN_PROCESS' && (
            <Button size="sm" variant="ghost" style={{ color: '#ef4444' }} onClick={() => handleCancelTicket(row.id, row.ticketNumber)}>
              Cancel
            </Button>
          )}
        </div>
      ),
    },
  ], []);

  return (
    <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
      
      {/* ── Header ── */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ fontSize: '22px', fontWeight: 700, margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Briefcase size={22} color="var(--color-accent)" />
            Job Work Billing & Subcontracting Register
          </h1>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', margin: '4px 0 0 0' }}>
            Track client inward rough, factory diamond conversion yield, customer billing & net commission profit.
          </p>
        </div>
        
        <div style={{ display: 'flex', gap: '12px' }}>
          <Button variant="secondary" onClick={fetchTickets} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            Refresh
          </Button>
          <Button variant="primary" onClick={() => navigate('/transactions/jobs/new')}>
            <Plus size={16} />
            Issue New Job Work
          </Button>
        </div>
      </div>

      {/* ── Section 1 & 2: Dual Currency Financial Summary Cards ── */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        
        {/* Row 1: Rupee (INR ₹) Cards */}
        <div>
          <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase', marginBottom: '8px', letterSpacing: '0.5px' }}>
            🇮🇳 INR (₹) FINANCIAL SUMMARY
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '14px' }}>
            <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderLeft: '4px solid #0284c7', borderRadius: '12px', padding: '14px 18px' }}>
              <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase' }}>Billed to Clients (₹)</div>
              <div style={{ fontSize: '20px', fontWeight: 800, color: '#0284c7', marginTop: '4px' }}>₹{totalBilledInr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
              <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>Completed tickets, excl. GST</span>
                {totalNetBilledInr > totalBilledInr && (
                  <span style={{ fontWeight: 600, color: '#0369a1' }}>Net with GST: ₹{totalNetBilledInr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                )}
              </div>
            </div>

            <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderLeft: '4px solid #d97706', borderRadius: '12px', padding: '14px 18px' }}>
              <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase' }}>Contractor Cost (₹)</div>
              <div style={{ fontSize: '20px', fontWeight: 800, color: '#d97706', marginTop: '4px' }}>₹{totalExpenseInr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
              <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>Completed tickets</div>
            </div>

            <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderLeft: '4px solid #16a34a', borderRadius: '12px', padding: '14px 18px' }}>
              <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase' }}>Net Margin (₹)</div>
              <div style={{ fontSize: '20px', fontWeight: 800, color: '#16a34a', marginTop: '4px' }}>₹{netCommissionInr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
              <div style={{ fontSize: '11px', color: '#16a34a', fontWeight: 600, marginTop: '2px' }}>Excl. GST, completed tickets</div>
            </div>
          </div>
        </div>

        {/* Row 2: Dollar (USD $) Cards */}
        <div>
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#2563eb', textTransform: 'uppercase', marginBottom: '8px', letterSpacing: '0.5px' }}>
            🇺🇸 USD ($) EXPORT FINANCIAL SUMMARY
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '14px' }}>
            <div style={{ background: 'var(--color-surface)', border: '1px solid #bfdbfe', borderLeft: '4px solid #2563eb', borderRadius: '12px', padding: '14px 18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ fontSize: '11px', fontWeight: 700, color: '#1e40af', textTransform: 'uppercase' }}>Billed to Clients ($)</div>
                <Badge variant="info">USD $</Badge>
              </div>
              <div style={{ fontSize: '20px', fontWeight: 800, color: '#2563eb', marginTop: '4px' }}>
                ${totalBilledUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })}
              </div>
              <div style={{ fontSize: '11px', color: '#1d4ed8', marginTop: '2px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>Gross Taxable Export</span>
                {totalNetBilledUsd > totalBilledUsd && (
                  <span style={{ fontWeight: 600, color: '#1e40af' }}>Net: ${totalNetBilledUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })}</span>
                )}
              </div>
            </div>

            <div style={{ background: 'var(--color-surface)', border: '1px solid #fef3c7', borderLeft: '4px solid #d97706', borderRadius: '12px', padding: '14px 18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ fontSize: '11px', fontWeight: 700, color: '#92400e', textTransform: 'uppercase' }}>Contractor Cost ($)</div>
                <Badge variant="warning">USD $</Badge>
              </div>
              <div style={{ fontSize: '20px', fontWeight: 800, color: '#b45309', marginTop: '4px' }}>
                ${totalExpenseUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })}
              </div>
              <div style={{ fontSize: '11px', color: '#b45309', marginTop: '2px' }}>Gross USD Job Expense</div>
            </div>

            <div style={{ background: 'var(--color-surface)', border: '1px solid #bbf7d0', borderLeft: '4px solid #16a34a', borderRadius: '12px', padding: '14px 18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ fontSize: '11px', fontWeight: 700, color: '#166534', textTransform: 'uppercase' }}>Net Margin ($)</div>
                <Badge variant="success">USD $</Badge>
              </div>
              <div style={{ fontSize: '20px', fontWeight: 800, color: '#16a34a', marginTop: '4px' }}>
                ${netCommissionUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })}
              </div>
              <div style={{ fontSize: '11px', color: '#16a34a', fontWeight: 600, marginTop: '2px' }}>USD Net Profit Margin</div>
            </div>
          </div>
        </div>

        {/* Row 3: In-Process Jobs Card */}
        <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderLeft: '4px solid #9333ea', borderRadius: '12px', padding: '14px 18px' }}>
          <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase' }}>In-Process Jobs</div>
          <div style={{ fontSize: '20px', fontWeight: 800, color: '#9333ea', marginTop: '4px' }}>{pendingCount} Tickets</div>
          <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>Pending Factory Conversion</div>
        </div>

      </div>

      {/* ── Main Data Grid Register ── */}
      <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '12px', padding: '16px' }}>
        
        {/* Register Toolbar: Tabs & Search */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '12px' }}>
          <div style={{ display: 'flex', gap: '8px' }}>
            <Button
              size="sm"
              variant={statusFilter === 'ALL' ? 'primary' : 'ghost'}
              onClick={() => setStatusFilter('ALL')}
            >
              All Tickets ({tickets.length})
            </Button>
            <Button
              size="sm"
              variant={statusFilter === 'IN_PROCESS' ? 'primary' : 'ghost'}
              onClick={() => setStatusFilter('IN_PROCESS')}
            >
              In Process ({tickets.filter(t => t.status === 'IN_PROCESS').length})
            </Button>
            <Button
              size="sm"
              variant={statusFilter === 'COMPLETED' ? 'primary' : 'ghost'}
              onClick={() => setStatusFilter('COMPLETED')}
            >
              Completed ({tickets.filter(t => t.status === 'COMPLETED').length})
            </Button>
          </div>

          <div style={{ width: '280px' }}>
            <Input
              type="text"
              placeholder="Search by Ticket #, Client or Vendor..."
              value={searchInputText}
              onChange={(e) => setSearchInputText(e.target.value)}
            />
          </div>
        </div>

        <DataGrid<IJobWorkTicket>
          data={filteredTickets}
          columns={columns}
          keyField="id"
          loading={loading}
          emptyTitle="No job work tickets found."
        />
      </div>

      {/* ── Receive & Bill Modal ── */}
      {receiveModalOpen && selectedTicket && (
        <Modal
          isOpen={receiveModalOpen}
          onClose={() => setReceiveModalOpen(false)}
          title={`Receive Converted Stock & Bill Client (${selectedTicket.ticketNumber})`}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div style={{ background: 'var(--color-background-subtle, #f8fafc)', padding: '12px 16px', borderRadius: '8px', border: '1px solid var(--color-border)', fontSize: '13px' }}>
              <div><strong>Client:</strong> {selectedTicket.customerName}</div>
              <div><strong>Inward Rough Received:</strong> {selectedTicket.inwardRoughCarats.toFixed(3)} Cts ({selectedTicket.inwardPieceCount} Pc Rough)</div>
              <div><strong>Service Type:</strong> {JOB_SERVICE_LABELS[selectedTicket.serviceType] || selectedTicket.serviceType}</div>
            </div>

            <div>
              <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '6px' }}>
                Resulting Converted Diamond Pieces *
              </label>
              <Input
                type="number"
                min="0"
                placeholder="0"
                value={outwardPcs}
                onChange={(e) => handlePcsChange(e.target.value)}
              />
            </div>

            <div>
              <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '6px' }}>
                Enter Carat Weight per Converted Piece (Cts)
              </label>
              {Number(outwardPcs) <= 0 ? (
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', fontStyle: 'italic', padding: '6px 0' }}>
                  Piece count is 0. Enter 1 or more pieces above to record converted diamond weights.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '180px', overflowY: 'auto' }}>
                  {pieceWeights.map((w, idx) => (
                    <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                      <span style={{ fontSize: '12px', fontWeight: 600, minWidth: '75px' }}>Piece #{idx + 1}:</span>
                      <Input
                        type="number"
                        step="0.001"
                        placeholder="0.000 Cts"
                        value={w}
                        onChange={(e) => {
                          const val = e.target.value;
                          setPieceWeights(prev => {
                            const next = [...prev];
                            next[idx] = val;
                            return next;
                          });
                        }}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Live Yield & Loss Summary */}
            {(() => {
              const totalOut = pieceWeights.reduce<number>((s, w) => s + (parseFloat(String(w)) || 0), 0);
              const loss = Math.max(0, selectedTicket.inwardRoughCarats - totalOut);
              const yieldPct = selectedTicket.inwardRoughCarats > 0 ? (totalOut / selectedTicket.inwardRoughCarats) * 100 : 0;
              const displayPcs = Number(outwardPcs) || 0;

              return (
                <div style={{ background: '#e0f2fe', padding: '12px 16px', borderRadius: '8px', color: '#0369a1', fontSize: '12px' }}>
                  <div><strong>Total Converted Weight:</strong> {totalOut.toFixed(3)} Cts ({displayPcs} Pcs)</div>
                  <div><strong>Process Loss:</strong> {loss.toFixed(3)} Cts ({(100 - yieldPct).toFixed(1)}% Loss)</div>
                  <div><strong>Process Yield:</strong> <span style={{ fontWeight: 700, color: '#16a34a' }}>{yieldPct.toFixed(1)}% Yield</span></div>
                </div>
              );
            })()}

            {/* ── Additional Costs Section ── */}
            <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <label style={{ fontSize: '12px', fontWeight: 700 }}>
                  Additional Costs (Flat Amount)
                </label>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setAdditionalCosts(prev => [
                      ...prev,
                      {
                        target: 'CLIENT',
                        amount: '',
                        remarks: '',
                        applyGst: true,
                        gstPct: selectedTicket.gstPct || 0,
                      }
                    ])
                  }
                >
                  <Plus size={14} style={{ marginRight: '4px' }} /> Add Cost
                </Button>
              </div>

              {additionalCosts.length === 0 ? (
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', fontStyle: 'italic', padding: '4px 0' }}>
                  No extra flat-rate costs added. Click "+ Add Cost" if extra charges apply to client, vendor, or both.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '180px', overflowY: 'auto' }}>
                  {additionalCosts.map((cost, idx) => (
                    <div key={idx} style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      {/* 1. Target dropdown: CLIENT, VENDOR, or BOTH */}
                      <select
                        value={cost.target}
                        onChange={(e) => {
                          const val = e.target.value as AdditionalCostTarget;
                          setAdditionalCosts(prev => {
                            const next = [...prev];
                            next[idx] = { ...next[idx], target: val };
                            return next;
                          });
                        }}
                        style={{
                          width: '145px',
                          padding: '6px 8px',
                          borderRadius: '6px',
                          border: '1px solid var(--color-border)',
                          fontSize: '12px',
                          background: 'var(--color-background)',
                          color: 'var(--color-text-primary)',
                        }}
                      >
                        <option value="CLIENT">Client</option>
                        <option value="VENDOR">Vendor (Mfr.)</option>
                        <option value="BOTH">Both (Client & Vendor)</option>
                      </select>

                      {/* 2. Amount input */}
                      <Input
                        type="number"
                        step="0.01"
                        placeholder={`${selectedTicket?.transactionCurrency === 'USD' ? '$' : '₹'} Amount`}
                        value={cost.amount}
                        onChange={(e) => {
                          const val = e.target.value;
                          setAdditionalCosts(prev => {
                            const next = [...prev];
                            next[idx] = { ...next[idx], amount: val };
                            return next;
                          });
                        }}
                        style={{ width: '105px' }}
                      />

                      {/* 3. Remarks input */}
                      <Input
                        type="text"
                        placeholder="Remark (e.g. Shape cost)"
                        value={cost.remarks}
                        onChange={(e) => {
                          const val = e.target.value;
                          setAdditionalCosts(prev => {
                            const next = [...prev];
                            next[idx] = { ...next[idx], remarks: val };
                            return next;
                          });
                        }}
                        style={{ flex: 1 }}
                      />

                      {/* 4. Apply GST checkbox */}
                      <label style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '11px',
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                        cursor: 'pointer',
                        color: 'var(--color-text-secondary)',
                        userSelect: 'none',
                      }}>
                        <input
                          type="checkbox"
                          checked={cost.applyGst}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setAdditionalCosts(prev => {
                              const next = [...prev];
                              next[idx] = {
                                ...next[idx],
                                applyGst: checked,
                                gstPct: checked ? (next[idx].gstPct || selectedTicket.gstPct || 0) : 0,
                              };
                              return next;
                            });
                          }}
                          style={{ width: '14px', height: '14px', cursor: 'pointer' }}
                        />
                        GST
                      </label>

                      {/* 5. Editable GST % and live calculation preview */}
                      {cost.applyGst ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                            <Input
                              type="number"
                              step="0.01"
                              min="0"
                              max="100"
                              value={cost.gstPct}
                              onChange={(e) => {
                                const val = e.target.value;
                                setAdditionalCosts(prev => {
                                  const next = [...prev];
                                  next[idx] = { ...next[idx], gstPct: val };
                                  return next;
                                });
                              }}
                              style={{ width: '55px', padding: '4px 6px', textAlign: 'right', fontSize: '12px' }}
                              title="GST % on this additional charge only (main price GST stays untouched)"
                            />
                            <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>%</span>
                          </div>
                          {Number(cost.amount) > 0 && Number(cost.gstPct || 0) > 0 && (
                            <span
                              style={{ fontSize: '11px', color: '#0284c7', fontWeight: 600, whiteSpace: 'nowrap' }}
                              title="GST Addition Cost & Total Applicable Price"
                            >
                              (+{selectedTicket?.transactionCurrency === 'USD' ? '$' : '₹'}{((Number(cost.amount) * Number(cost.gstPct || 0)) / 100).toFixed(2)} = {selectedTicket?.transactionCurrency === 'USD' ? '$' : '₹'}{(Number(cost.amount) + (Number(cost.amount) * Number(cost.gstPct || 0)) / 100).toFixed(2)})
                            </span>
                          )}
                        </div>
                      ) : (
                        <span style={{ fontSize: '10px', color: 'var(--color-text-secondary)', width: '65px', textAlign: 'center' }}>
                          Exempt
                        </span>
                      )}

                      {/* 6. Remove button */}
                      <Button
                        size="sm"
                        variant="ghost"
                        style={{ color: '#ef4444', padding: '4px 6px' }}
                        onClick={() =>
                          setAdditionalCosts(prev => prev.filter((_, i) => i !== idx))
                        }
                      >
                        ✕
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Live Financial Summary in Receive Modal */}
            {(() => {
              if (!selectedTicket) return null;
              const sym = selectedTicket.transactionCurrency === 'USD' ? '$' : '₹';
              const inCts = Number(selectedTicket.inwardRoughCarats) || 0;
              const clientRate = Number(selectedTicket.clientBilledRate) || 0;
              const contractorRate = Number(selectedTicket.contractorExpenseRate) || 0;
              const gstPct = Number(selectedTicket.gstPct) || 0;

              const baseClient = inCts * clientRate;
              const baseContractor = inCts * contractorRate;

              const clientExtras = additionalCosts.filter(c => c.target === 'CLIENT' || c.target === 'BOTH');
              const vendorExtras = additionalCosts.filter(c => c.target === 'VENDOR' || c.target === 'BOTH');

              const addlClient = clientExtras.reduce((s, c) => s + (Number(c.amount) || 0), 0);
              const addlVendor = vendorExtras.reduce((s, c) => s + (Number(c.amount) || 0), 0);

              let mainGst = 0;
              if (gstPct > 0) mainGst = (baseClient * gstPct) / 100;

              let extraClientGst = 0;
              for (const c of clientExtras) {
                if (c.applyGst !== false) {
                  const r = Number(c.gstPct ?? gstPct);
                  if (r > 0) extraClientGst += ((Number(c.amount) || 0) * r) / 100;
                }
              }

              let extraVendorGst = 0;
              for (const c of vendorExtras) {
                if (c.applyGst !== false) {
                  const r = Number(c.gstPct ?? gstPct);
                  if (r > 0) extraVendorGst += ((Number(c.amount) || 0) * r) / 100;
                }
              }

              const totalTaxable = baseClient + addlClient;
              const totalGst = mainGst + extraClientGst;
              const netInvoiceTotal = Math.round(totalTaxable + totalGst);

              const totalContractor = Math.round(baseContractor + addlVendor + extraVendorGst);
              const baseTaxableContractor = baseContractor + addlVendor;
              const contractorTdsAmt = contractorTdsApplicable ? Math.round((baseTaxableContractor * (Number(contractorTdsRate) || 0)) / 100) : 0;
              const netContractorPayable = totalContractor - contractorTdsAmt;
              // The subcontractor's GST on extras is input tax credit, not a cost.
              const netProfit = round2(totalTaxable - (totalContractor - extraVendorGst));

              return (
                <div style={{ background: 'var(--color-background-subtle, #f8fafc)', border: '1px solid var(--color-border)', borderRadius: '8px', padding: '12px 14px', fontSize: '12px' }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px' }}>
                    <div style={{ borderRight: '1px solid var(--color-border)', paddingRight: '12px' }}>
                      <div style={{ fontWeight: 700, color: '#0284c7', marginBottom: '6px', textTransform: 'uppercase', fontSize: '11px' }}>Client Billing Breakdown</div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--color-text-secondary)', marginBottom: '3px' }}>
                        <span>Base Price ({inCts.toFixed(3)} Cts @ {sym}{clientRate}):</span>
                        <strong>{sym}{baseClient.toLocaleString('en-IN')}</strong>
                      </div>
                      {addlClient > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', color: '#6366f1', marginBottom: '3px' }}>
                          <span>+ Extra Charges:</span>
                          <strong>+{sym}{addlClient.toLocaleString('en-IN')}</strong>
                        </div>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600, borderTop: '1px dashed var(--color-border)', marginTop: '4px', paddingTop: '4px' }}>
                        <span>Gross Taxable Income:</span>
                        <strong>{sym}{totalTaxable.toLocaleString('en-IN')}</strong>
                      </div>
                      {totalGst > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', color: '#047857', marginTop: '2px' }}>
                          <span>+ GST ({gstPct}%):</span>
                          <strong>+{sym}{totalGst.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</strong>
                        </div>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, color: '#0369a1', fontSize: '13px', marginTop: '4px', borderTop: '1px solid var(--color-border)', paddingTop: '4px' }}>
                        <span>Net Client Invoice:</span>
                        <span>{sym}{netInvoiceTotal.toLocaleString('en-IN')}</span>
                      </div>
                    </div>

                    <div>
                      <div style={{ fontWeight: 700, color: '#d97706', marginBottom: '6px', textTransform: 'uppercase', fontSize: '11px' }}>Subcontractor & Profit</div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--color-text-secondary)', marginBottom: '3px' }}>
                        <span>Base Factory ({inCts.toFixed(3)} Cts @ {sym}{contractorRate}):</span>
                        <strong>{sym}{baseContractor.toLocaleString('en-IN')}</strong>
                      </div>
                      {addlVendor > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', color: '#d97706', marginBottom: '3px' }}>
                          <span>+ Extra Vendor:</span>
                          <strong>+{sym}{addlVendor.toLocaleString('en-IN')}</strong>
                        </div>
                      )}
                      {extraVendorGst > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', color: '#d97706', marginBottom: '3px' }}>
                          <span>+ Vendor GST:</span>
                          <strong>+{sym}{extraVendorGst.toFixed(2)}</strong>
                        </div>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600, borderTop: '1px dashed var(--color-border)', marginTop: '4px', paddingTop: '4px' }}>
                        <span>Total Factory Cost:</span>
                        <strong>{sym}{totalContractor.toLocaleString('en-IN')}</strong>
                      </div>

                      {/* Contractor TDS Checkbox & Calculation */}
                      <div style={{ marginTop: '8px', padding: '6px 8px', background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '6px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={contractorTdsApplicable}
                              onChange={(e) => setContractorTdsApplicable(e.target.checked)}
                              style={{ width: '13px', height: '13px' }}
                            />
                            <strong>Deduct TDS (Sec 194C)</strong>
                          </label>
                          {contractorTdsApplicable && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                              <Input
                                type="number"
                                step="0.01"
                                min="0"
                                max="100"
                                value={contractorTdsRate}
                                onChange={(e) => setContractorTdsRate(parseFloat(e.target.value) || 0)}
                                style={{ width: '50px', padding: '2px 4px', textAlign: 'right', fontSize: '11px' }}
                              />
                              <span style={{ fontSize: '11px' }}>%</span>
                            </div>
                          )}
                        </div>
                        {contractorTdsApplicable && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', color: '#dc2626', fontSize: '11px', marginTop: '4px' }}>
                            <span>Less: TDS (Sec 194C @ {contractorTdsRate}%):</span>
                            <strong>-{sym}{contractorTdsAmt.toLocaleString('en-IN')}</strong>
                          </div>
                        )}
                        {contractorTdsApplicable && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', color: '#d97706', fontSize: '11px', marginTop: '2px', fontWeight: 700 }}>
                            <span>Net Factory Payable:</span>
                            <span>{sym}{netContractorPayable.toLocaleString('en-IN')}</span>
                          </div>
                        )}
                      </div>

                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, color: '#16a34a', fontSize: '13px', marginTop: '6px', borderTop: '1px solid var(--color-border)', paddingTop: '4px' }}>
                        <span>Est. Net Profit:</span>
                        <span>{sym}{netProfit.toLocaleString('en-IN')} ({totalTaxable > 0 ? ((netProfit / totalTaxable) * 100).toFixed(0) : 0}%)</span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px', marginTop: '12px' }}>
              <Button variant="ghost" onClick={() => setReceiveModalOpen(false)}>Cancel</Button>
              <Button
                variant="primary"
                disabled={completing || Number(outwardPcs) <= 0}
                loading={completing}
                title={Number(outwardPcs) <= 0 ? 'Enter at least 1 piece to complete job' : undefined}
                onClick={handleCompleteJob}
              >
                Complete Job & Post GL Ledger Entries
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ── Edit Job Work Modal ── */}
      {editModalOpen && editingTicket && (
        <Modal
          isOpen={editModalOpen}
          onClose={() => setEditModalOpen(false)}
          title={`Edit Job Work Ticket (${editingTicket.ticketNumber})`}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxHeight: '80vh', overflowY: 'auto', paddingRight: '4px' }}>
            
            {/* Ticket Header Reference & Status Badge */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'var(--color-background-subtle, #f8fafc)', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
              <div>
                <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)', textTransform: 'uppercase', fontWeight: 700 }}>
                  Ticket Reference
                </span>
                <div style={{ fontSize: '14px', fontWeight: 700, color: '#0284c7' }}>
                  {editingTicket.ticketNumber}
                </div>
              </div>
              <div>
                {editingTicket.status === 'COMPLETED' ? (
                  <Badge variant="success">Completed & Billed</Badge>
                ) : (
                  <Badge variant="warning">In Process</Badge>
                )}
              </div>
            </div>

            {/* Accounting Sync Alert for Completed Tickets */}
            {editingTicket.status === 'COMPLETED' && (
              <div style={{
                background: 'rgba(2, 132, 199, 0.08)',
                border: '1px solid rgba(2, 132, 199, 0.25)',
                borderRadius: '8px',
                padding: '10px 14px',
                fontSize: '12px',
                color: '#0369a1',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
              }}>
                <Info size={18} style={{ flexShrink: 0 }} />
                <span>
                  <strong>Automatic Accounting Synchronization:</strong> Modifying rates, weights, taxes, or additional charges will automatically update the General Ledger (GL) entries and synchronize the customer & vendor payment due balances (Outstanding Bills).
                </span>
              </div>
            )}

            {/* Section: Parties & Basic Details */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                  Customer / Party *
                </label>
                <select
                  value={editCustomerId}
                  onChange={(e) => setEditCustomerId(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    fontSize: '13px',
                    background: 'var(--color-background)',
                    color: 'var(--color-text-primary)',
                  }}
                >
                  <option value="">Select Customer Party...</option>
                  {parties.map((p) => (
                    <option key={p.value} value={p.value}>{p.label}</option>
                  ))}
                </select>
              </div>

              <div>
                <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                  Subcontractor / Factory
                </label>
                <select
                  value={editSubcontractorId}
                  onChange={(e) => setEditSubcontractorId(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    fontSize: '13px',
                    background: 'var(--color-background)',
                    color: 'var(--color-text-primary)',
                  }}
                >
                  <option value="">None / In-House</option>
                  {parties.map((p) => (
                    <option key={p.value} value={p.value}>{p.label}</option>
                  ))}
                </select>
              </div>

              <div>
                <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                  Voucher Date
                </label>
                <Input
                  type="date"
                  value={editVoucherDate}
                  onChange={(e) => setEditVoucherDate(e.target.value)}
                />
              </div>

              <div>
                <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                  Service Type
                </label>
                <select
                  value={editServiceType}
                  onChange={(e) => setEditServiceType(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    fontSize: '13px',
                    background: 'var(--color-background)',
                    color: 'var(--color-text-primary)',
                  }}
                >
                  <option value="MAKEABLE_TO_POLISH">Makeable to Polish</option>
                  <option value="ROUGH_TO_4P">Rough to 4P</option>
                  <option value="ROUGH_TO_POLISH">Rough to Polish</option>
                  <option value="DIAMOND_CONVERSION">Diamond Conversion</option>
                </select>
              </div>
            </div>

            {/* Section: Currency & Rates */}
            <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '12px' }}>
              <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase', marginBottom: '8px' }}>
                Currency & Financial Rates
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: editCurrency === 'USD' ? '1fr 1fr 1fr' : '1fr 1fr', gap: '12px', marginBottom: '12px' }}>
                <div>
                  <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                    Transaction Currency
                  </label>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <Button
                      size="sm"
                      type="button"
                      variant={editCurrency === 'INR' ? 'primary' : 'secondary'}
                      onClick={() => setEditCurrency('INR')}
                      style={{ flex: 1 }}
                    >
                      ₹ INR
                    </Button>
                    <Button
                      size="sm"
                      type="button"
                      variant={editCurrency === 'USD' ? 'primary' : 'secondary'}
                      onClick={() => setEditCurrency('USD')}
                      style={{ flex: 1 }}
                    >
                      $ USD
                    </Button>
                  </div>
                </div>

                {editCurrency === 'USD' && (
                  <div>
                    <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                      Exchange Rate (₹/$)
                    </label>
                    <Input
                      type="number"
                      step="0.01"
                      value={editExchangeRate}
                      onChange={(e) => setEditExchangeRate(e.target.value)}
                    />
                  </div>
                )}

                <div>
                  <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                    GST Rate (%)
                  </label>
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="0"
                    value={editGstRate}
                    onChange={(e) => setEditGstRate(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: '10px' }}>
                <div>
                  <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                    Inward Carats *
                  </label>
                  <Input
                    type="number"
                    step="0.001"
                    min="0.001"
                    value={editInwardRoughCarats}
                    onChange={(e) => setEditInwardRoughCarats(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                    Inward Pieces
                  </label>
                  <Input
                    type="number"
                    min="1"
                    value={editInwardPieceCount}
                    onChange={(e) => setEditInwardPieceCount(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                    Client Rate ({editCalculations.currSym}/Ct)
                  </label>
                  <Input
                    type="number"
                    step="0.01"
                    value={editClientBilledRate}
                    onChange={(e) => setEditClientBilledRate(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                    Contractor Rate ({editCalculations.currSym}/Ct)
                  </label>
                  <Input
                    type="number"
                    step="0.01"
                    value={editContractorExpenseRate}
                    onChange={(e) => setEditContractorExpenseRate(e.target.value)}
                  />
                </div>
              </div>
            </div>

            {/* Section: Outward Converted Output (for Completed tickets) */}
            {editingTicket.status === 'COMPLETED' && (
              <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '12px' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase', marginBottom: '8px' }}>
                  Outward Converted Diamond Yield
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                  <div>
                    <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                      Outward Polished Carats (Cts)
                    </label>
                    <Input
                      type="number"
                      step="0.001"
                      min="0"
                      value={editOutwardCarats}
                      onChange={(e) => setEditOutwardCarats(e.target.value)}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                      Outward Pieces Count
                    </label>
                    <Input
                      type="number"
                      min="0"
                      value={editOutwardPieces}
                      onChange={(e) => setEditOutwardPieces(e.target.value)}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Section: Additional Charges */}
            <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <label style={{ fontSize: '12px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase' }}>
                  Additional Flat Charges ({editCalculations.currSym})
                </label>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setEditAdditionalCosts(prev => [
                      ...prev,
                      {
                        target: 'CLIENT',
                        amount: '',
                        remarks: '',
                        applyGst: true,
                        gstPct: editGstRate || 0,
                      }
                    ])
                  }
                >
                  <Plus size={14} style={{ marginRight: '4px' }} /> Add Cost
                </Button>
              </div>

              {editAdditionalCosts.length === 0 ? (
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', fontStyle: 'italic', padding: '4px 0' }}>
                  No extra flat-rate charges added. Click "+ Add Cost" if extra charges apply to client, vendor, or both.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '180px', overflowY: 'auto' }}>
                  {editAdditionalCosts.map((cost, idx) => (
                    <div key={idx} style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      <select
                        value={cost.target}
                        onChange={(e) => {
                          const val = e.target.value as AdditionalCostTarget;
                          setEditAdditionalCosts(prev => {
                            const next = [...prev];
                            next[idx] = { ...next[idx], target: val };
                            return next;
                          });
                        }}
                        style={{
                          width: '135px',
                          padding: '6px 8px',
                          borderRadius: '6px',
                          border: '1px solid var(--color-border)',
                          fontSize: '12px',
                          background: 'var(--color-background)',
                          color: 'var(--color-text-primary)',
                        }}
                      >
                        <option value="CLIENT">Client</option>
                        <option value="VENDOR">Vendor (Mfr.)</option>
                        <option value="BOTH">Both</option>
                      </select>

                      <Input
                        type="number"
                        step="0.01"
                        placeholder={`${editCalculations.currSym} Amount`}
                        value={cost.amount}
                        onChange={(e) => {
                          const val = e.target.value;
                          setEditAdditionalCosts(prev => {
                            const next = [...prev];
                            next[idx] = { ...next[idx], amount: val };
                            return next;
                          });
                        }}
                        style={{ width: '105px' }}
                      />

                      <Input
                        type="text"
                        placeholder="Remark"
                        value={cost.remarks}
                        onChange={(e) => {
                          const val = e.target.value;
                          setEditAdditionalCosts(prev => {
                            const next = [...prev];
                            next[idx] = { ...next[idx], remarks: val };
                            return next;
                          });
                        }}
                        style={{ flex: 1 }}
                      />

                      <label style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '11px',
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                        cursor: 'pointer',
                        color: 'var(--color-text-secondary)',
                      }}>
                        <input
                          type="checkbox"
                          checked={cost.applyGst}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setEditAdditionalCosts(prev => {
                              const next = [...prev];
                              next[idx] = {
                                ...next[idx],
                                applyGst: checked,
                                gstPct: checked ? (next[idx].gstPct || editGstRate || 0) : 0,
                              };
                              return next;
                            });
                          }}
                          style={{ width: '14px', height: '14px' }}
                        />
                        GST
                      </label>

                      {cost.applyGst ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            max="100"
                            value={cost.gstPct}
                            onChange={(e) => {
                              const val = e.target.value;
                              setEditAdditionalCosts(prev => {
                                const next = [...prev];
                                next[idx] = { ...next[idx], gstPct: val };
                                return next;
                              });
                            }}
                            style={{ width: '50px', padding: '4px 6px', textAlign: 'right', fontSize: '11px' }}
                          />
                          <span style={{ fontSize: '11px' }}>%</span>
                        </div>
                      ) : (
                        <span style={{ fontSize: '10px', color: 'var(--color-text-secondary)', width: '55px', textAlign: 'center' }}>
                          Exempt
                        </span>
                      )}

                      <Button
                        size="sm"
                        variant="ghost"
                        style={{ color: '#ef4444', padding: '4px 6px' }}
                        onClick={() =>
                          setEditAdditionalCosts(prev => prev.filter((_, i) => i !== idx))
                        }
                      >
                        ✕
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Subcontractor TDS (Sec 194C) */}
            <div style={{
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              borderRadius: '8px',
              padding: '10px 14px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
            }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={editContractorTdsApplicable}
                  onChange={(e) => setEditContractorTdsApplicable(e.target.checked)}
                  style={{ width: '15px', height: '15px' }}
                />
                Deduct Contractor TDS (Sec 194C)
              </label>

              {editContractorTdsApplicable && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' }}>
                  <span>Rate:</span>
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    max="100"
                    value={editContractorTdsRate}
                    onChange={(e) => setEditContractorTdsRate(parseFloat(e.target.value) || 0)}
                    style={{ width: '60px', padding: '4px 6px', textAlign: 'right', fontSize: '12px' }}
                  />
                  <span>%</span>
                  <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                    (1% Indv/HUF, 2% Others)
                  </span>
                </div>
              )}
            </div>

            {/* Live Financial Preview Panel */}
            <div style={{
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              borderRadius: '8px',
              padding: '12px 16px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}>
              <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase' }}>
                Live Recalculation Preview
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px', fontSize: '12px' }}>
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>Client Gross:</span>
                  <div style={{ fontWeight: 700, color: '#0284c7' }}>
                    {editCalculations.currSym}{editCalculations.baseClientTotal.toFixed(2)}
                    {editCalculations.additionalClientTotal > 0 && ` (+${editCalculations.currSym}${editCalculations.additionalClientTotal.toFixed(2)})`}
                  </div>
                </div>

                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>Contractor Cost:</span>
                  <div style={{ fontWeight: 700, color: '#d97706' }}>
                    {editCalculations.currSym}{editCalculations.baseContractorTotal.toFixed(2)}
                    {editCalculations.additionalVendorTotal > 0 && ` (+${editCalculations.currSym}${editCalculations.additionalVendorTotal.toFixed(2)})`}
                  </div>
                  {editCalculations.contractorTdsAmount > 0 && (
                    <div style={{ fontSize: '11px', color: '#dc2626', fontWeight: 600 }}>
                      Less TDS (194C): -{editCalculations.currSym}{editCalculations.contractorTdsAmount.toFixed(2)}
                    </div>
                  )}
                  {editCalculations.contractorTdsAmount > 0 && (
                    <div style={{ fontSize: '11px', color: '#d97706', fontWeight: 700 }}>
                      Net Payable: {editCalculations.currSym}{editCalculations.netContractorPayable.toFixed(2)}
                    </div>
                  )}
                </div>

                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>Total Client GST:</span>
                  <div style={{ fontWeight: 700, color: '#6366f1' }}>
                    +{editCalculations.currSym}{editCalculations.totalClientGst.toFixed(2)}
                  </div>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px', fontSize: '12px', borderTop: '1px dashed var(--color-border)', paddingTop: '6px' }}>
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>Client Round Off:</span>
                  <div style={{ fontWeight: 600 }}>
                    {editCalculations.clientRoundOff >= 0 ? '+' : '-'}{editCalculations.currSym}{Math.abs(editCalculations.clientRoundOff).toFixed(2)}
                  </div>
                </div>

                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>Net Client Total (Recv):</span>
                  <div style={{ fontWeight: 800, color: '#0284c7', fontSize: '14px' }}>
                    {editCalculations.currSym}{editCalculations.netClientTotal.toLocaleString('en-IN')}
                  </div>
                </div>

                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>Net Margin / Profit:</span>
                  <div style={{ fontWeight: 800, color: '#16a34a', fontSize: '14px' }}>
                    {editCalculations.currSym}{editCalculations.netMarginAmount.toLocaleString('en-IN')} ({editCalculations.netMarginPct.toFixed(0)}%)
                  </div>
                </div>
              </div>
            </div>

            {/* Narration */}
            <div>
              <label style={{ fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '4px' }}>
                Narration / Remarks
              </label>
              <Input
                type="text"
                placeholder="Optional notes or job instructions..."
                value={editNarration}
                onChange={(e) => setEditNarration(e.target.value)}
              />
            </div>

            {/* Modal Actions */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px', marginTop: '8px' }}>
              <Button variant="ghost" onClick={() => setEditModalOpen(false)} disabled={savingEdit}>
                Cancel
              </Button>
              <Button variant="primary" onClick={handleSaveEdit} disabled={savingEdit}>
                {savingEdit ? (
                  <>Saving & Synchronizing...</>
                ) : editingTicket.status === 'COMPLETED' ? (
                  <>Save & Update Ledger</>
                ) : (
                  <>Save Changes</>
                )}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ── Standard DIAMO Print Preview Modal (Exact match to Image 2) ── */}
      {printData && (
        <PrintTemplate
          type="INVOICE"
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
