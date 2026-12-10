// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — CompanyListPage UI Component
// ═══════════════════════════════════════════════════════════════

import React, { useEffect, useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus, Edit2, Trash2, Building, CheckCircle } from 'lucide-react';
import { useIpc } from '../../hooks/useIpc';
import { DataGrid, Column } from '../../components/ui/DataGrid';
import { Button, Badge, Input, Modal, useToast } from '../../components/ui';
import { useCompanyStore } from '../../state/company-store';
import { loadCompanyContext } from '../../services/company-context';
import { ICompany } from './company.types';

const ROUTES = {
  new: '/masters/business/companies/new',
  edit: (id: number) => `/masters/business/companies/edit/${id}`,
} as const;

export const CompanyListPage: React.FC = () => {
  const navigate = useNavigate();
  const { showToast } = useToast();
  const setCompanies = useCompanyStore((s) => s.setCompanies);

  const { data: companies, loading, invoke: fetchCompanies } = useIpc<ICompany[]>('company:list');
  const { invoke: deleteCompany } = useIpc<void>('company:delete');
  const { invoke: updateCompany } = useIpc<any>('company:update');

  const refresh = useCallback(async () => {
    const res = await fetchCompanies();
    if (res.success && res.data) {
      setCompanies(res.data);
    }
  }, [fetchCompanies, setCompanies]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // CMP-03: deleting a company erases everything in it, so the company name must be typed.
  const [deleteTarget, setDeleteTarget] = useState<{ id: number; name: string } | null>(null);
  const [typedName, setTypedName] = useState('');
  const [deleting, setDeleting] = useState(false);

  const handleDelete = (id: number, name: string) => {
    setTypedName('');
    setDeleteTarget({ id, name });
  };

  const confirmDelete = async () => {
    if (!deleteTarget || typedName.trim() !== deleteTarget.name) return;
    setDeleting(true);
    try {
      const res = await deleteCompany(deleteTarget.id);
      if (res.success) {
        showToast('Company and all connected records deleted successfully (a safety backup was taken first)', 'success');
        setDeleteTarget(null);
        await refresh();
        await loadCompanyContext();
      } else {
        showToast(res.error || 'Failed to delete company', 'error');
      }
    } finally {
      setDeleting(false);
    }
  };

  const handleToggleStatus = async (row: ICompany) => {
    const newStatus = row.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const res = await updateCompany({ id: row.id, data: { ...row, status: newStatus } });
    if (res.success) {
      showToast(`Status updated to ${newStatus}`, 'success');
      await refresh();
      await loadCompanyContext();
    } else {
      showToast(res.error || 'Failed to update status', 'error');
    }
  };

  const columns: Column<ICompany>[] = [
    {
      key: 'companyCode',
      header: 'CODE',
      width: '100px',
      mono: true,
      sortable: true,
    },
    {
      key: 'companyName',
      header: 'COMPANY NAME',
      sortable: true,
      render: (row) => (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Building size={16} color="var(--color-accent)" />
          <span style={{ fontWeight: 500 }}>{row.companyName}</span>
          {row.isDefault && (
            <Badge variant="primary" style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', padding: '1px 6px', fontSize: '10px' }}>
              <CheckCircle size={10} /> Default
            </Badge>
          )}
        </div>
      ),
    },
    {
      key: 'city',
      header: 'CITY',
      sortable: true,
      render: (row) => row.city || '—',
    },
    {
      key: 'gstinNumber',
      header: 'GSTIN',
      render: (row) => row.gstinNumber || '—',
    },
    {
      key: 'status',
      header: 'STATUS',
      width: '120px',
      sortable: true,
      render: (row) => {
        const variant = row.status === 'ACTIVE' ? 'success' : row.status === 'INACTIVE' ? 'warning' : 'danger';
        return (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleToggleStatus(row);
            }}
            style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}
            title="Click to toggle status"
          >
            <Badge variant={variant}>{row.status}</Badge>
          </button>
        );
      },
    },
    {
      key: 'actions',
      header: 'ACTIONS',
      width: '150px',
      align: 'center',
      render: (row) => (
        <div style={{ display: 'flex', justifyContent: 'center', gap: '12px' }}>
          <button
            onClick={(e) => {
              e.stopPropagation();
              navigate(ROUTES.edit(row.id));
            }}
            title="Edit Company"
            style={{
              background: 'none',
              border: 'none',
              cursor: 'pointer',
              color: 'var(--color-text-secondary)',
              padding: 4,
            }}
          >
            <Edit2 size={14} />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleDelete(row.id, row.companyName);
            }}
            title="Delete Company"
            style={{
              background: 'none',
              border: 'none',
              cursor: 'pointer',
              color: 'var(--color-danger)',
              padding: 4,
            }}
          >
            <Trash2 size={14} />
          </button>
        </div>
      ),
    },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)', width: '100%' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ fontSize: 'var(--text-title)', fontWeight: 700, color: 'var(--color-primary)' }}>
            Company Master
          </h1>
          <p style={{ fontSize: 'var(--text-body)', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
            Configure legal entities, contact details, tax identification, and bank credentials.
          </p>
        </div>
        <Button
          variant="primary"
          onClick={() => navigate(ROUTES.new)}
          style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
        >
          <Plus size={16} /> Add Company
        </Button>
      </div>

      <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-lg)', padding: 'var(--spacing-md)' }}>
        <DataGrid
          columns={columns}
          data={companies || []}
          keyField="id"
          loading={loading}
          emptyTitle="No Companies Found"
          emptyDescription="Create your first legal entity to get started."
          emptyAction={{
            label: 'Add Company',
            onClick: () => navigate(ROUTES.new),
          }}
        />
      </div>
      <Modal
        isOpen={!!deleteTarget}
        onClose={() => !deleting && setDeleteTarget(null)}
        title="Delete company permanently"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteTarget(null)} disabled={deleting}>Cancel</Button>
            <Button
              variant="danger"
              onClick={confirmDelete}
              disabled={deleting || typedName.trim() !== (deleteTarget?.name ?? '')}
            >
              {deleting ? 'Deleting…' : 'Delete company'}
            </Button>
          </>
        }
      >
        <p style={{ fontSize: 'var(--text-body)', marginBottom: 12 }}>
          All transactions, invoices, stock, accounts and financial data of <strong>{deleteTarget?.name}</strong> will be permanently erased.
          A full database backup is taken first. This cannot be undone.
        </p>
        <Input
          label={`Type the company name to confirm`}
          value={typedName}
          onChange={(e) => setTypedName(e.target.value)}
          placeholder={deleteTarget?.name}
          autoFocus
        />
      </Modal>
    </div>
  );
};
