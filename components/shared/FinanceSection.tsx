'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Plus, Search, Pencil, Trash2, TrendingUp, TrendingDown, Wallet, Receipt, X, Loader2,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from './api';
import type { FinanceRecord, FinanceRecordType } from '@/lib/types';

interface FinanceResponse {
  rows: FinanceRecord[];
  summary: { income: number; expense: number; balance: number; count: number };
  categories: string[];
}

interface FormState {
  id: string | null;
  title: string;
  type: FinanceRecordType;
  category: string;
  amount: string;
  recordDate: string;
  reference: string;
  description: string;
}

const overlayStyle: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 60,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 16,
  background: 'rgba(2, 6, 23, 0.55)',
  backdropFilter: 'blur(6px)',
  WebkitBackdropFilter: 'blur(6px)',
};

const labelStyle: React.CSSProperties = {
  display: 'block',
  fontSize: 13,
  fontWeight: 600,
  color: 'var(--accent)',
  marginBottom: 6,
};

const fieldStyle: React.CSSProperties = {
  width: '100%',
  padding: '9px 12px',
  borderRadius: 'var(--radius-sm)',
  border: '1.5px solid var(--secondary)',
  background: 'var(--secondary-lighter)',
  fontSize: 13,
  color: 'var(--text)',
  outline: 'none',
};

const money = (n: number) =>
  `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(Math.round(n))} MMK`;

const dateLabel = (ms: number) =>
  new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

/** `<input type="date">` works in local time — shift before slicing the ISO day. */
function toDateInput(ms: number): string {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function emptyForm(): FormState {
  return {
    id: null,
    title: '',
    type: 'expense',
    category: 'Other',
    amount: '',
    recordDate: toDateInput(Date.now()),
    reference: '',
    description: '',
  };
}

function fromRecord(record: FinanceRecord): FormState {
  return {
    id: record.id,
    title: record.title,
    type: record.type,
    category: record.category,
    amount: String(record.amount),
    recordDate: toDateInput(record.record_date),
    reference: record.reference ?? '',
    description: record.description ?? '',
  };
}

export default function FinanceSection() {
  const [data, setData] = useState<FinanceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | FinanceRecordType>('all');
  const [categoryFilter, setCategoryFilter] = useState('all');

  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<FinanceRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await apiFetch<FinanceResponse>('/api/finance'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load finance records');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    void load();
  }, [load]);

  const categories = useMemo(() => data?.categories ?? [], [data]);
  const rows = useMemo(() => data?.rows ?? [], [data]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (typeFilter !== 'all' && r.type !== typeFilter) return false;
      if (categoryFilter !== 'all' && r.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        r.title.toLowerCase().includes(q) ||
        r.category.toLowerCase().includes(q) ||
        (r.reference ?? '').toLowerCase().includes(q) ||
        (r.description ?? '').toLowerCase().includes(q) ||
        r.created_by_name.toLowerCase().includes(q)
      );
    });
  }, [rows, query, typeFilter, categoryFilter]);

  const filteredTotals = useMemo(() => {
    const income = filtered.filter((r) => r.type === 'income').reduce((s, r) => s + r.amount, 0);
    const expense = filtered.filter((r) => r.type === 'expense').reduce((s, r) => s + r.amount, 0);
    return { income, expense, balance: income - expense };
  }, [filtered]);

  const save = async () => {
    if (!form || saving) return;
    if (!form.title.trim()) {
      toast.error('Please enter a title');
      return;
    }
    const amount = Number(form.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error('Please enter a positive amount');
      return;
    }
    const recordDate = new Date(`${form.recordDate}T00:00:00`).getTime();
    if (!Number.isFinite(recordDate)) {
      toast.error('Please choose a valid date');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        title: form.title.trim(),
        type: form.type,
        category: form.category,
        amount,
        recordDate,
        reference: form.reference.trim() || null,
        description: form.description.trim() || null,
      };
      if (form.id) {
        await apiFetch<{ record: FinanceRecord }>(`/api/finance/${form.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        toast.success('Finance record updated');
      } else {
        await apiFetch<{ record: FinanceRecord }>('/api/finance', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        toast.success('Finance record added');
      }
      setForm(null);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save the record');
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await apiFetch<{ ok: boolean }>(`/api/finance/${deleteTarget.id}`, { method: 'DELETE' });
      toast.success('Finance record deleted');
      setDeleteTarget(null);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete the record');
    } finally {
      setDeleting(false);
    }
  };

  const cards = [
    {
      label: 'Total Income',
      value: money(data?.summary.income ?? 0),
      icon: TrendingUp,
      color: '#16a34a',
      background: 'rgba(52,211,153,0.14)',
    },
    {
      label: 'Total Expenses',
      value: money(data?.summary.expense ?? 0),
      icon: TrendingDown,
      color: '#dc2626',
      background: 'rgba(248,113,113,0.14)',
    },
    {
      label: 'Net Balance',
      value: money(data?.summary.balance ?? 0),
      icon: Wallet,
      color: 'var(--primary)',
      background: 'rgba(40,114,161,0.14)',
    },
    {
      label: 'Records',
      value: String(data?.summary.count ?? 0),
      icon: Receipt,
      color: 'var(--accent)',
      background: 'var(--surface)',
    },
  ];

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-5">
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', marginBottom: 4 }}>Finance</h1>
          <p style={{ fontSize: 14, color: 'var(--text-light)' }}>University budget and financial overview</p>
        </div>
        <button
          onClick={() => setForm(emptyForm())}
          className="btn btn-sm gap-1.5 border-none text-white"
          style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))' }}
        >
          <Plus size={15} /> Add Record
        </button>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        {cards.map(({ label, value, icon: Icon, color, background }) => (
          <div
            key={label}
            className="bg-base-100"
            style={{
              borderRadius: 'var(--radius-lg)',
              border: '1px solid var(--surface-border)',
              boxShadow: 'var(--shadow-sm)',
              padding: '16px 18px',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-light)' }}>{label}</span>
              <span
                className="flex items-center justify-center"
                style={{ width: 30, height: 30, borderRadius: 9, background, color }}
              >
                <Icon size={15} />
              </span>
            </div>
            <div style={{ marginTop: 10, fontSize: 18, fontWeight: 800, color: 'var(--accent)', wordBreak: 'break-word' }}>
              {loading ? '—' : value}
            </div>
          </div>
        ))}
      </div>

      <div
        className="bg-base-100"
        style={{
          borderRadius: 'var(--radius-lg)',
          border: '1px solid var(--surface-border)',
          boxShadow: 'var(--shadow-sm)',
          overflow: 'hidden',
        }}
      >
        <div className="flex flex-wrap items-center gap-2 p-4" style={{ borderBottom: '1px solid var(--surface)' }}>
          <div
            className="flex items-center gap-2"
            style={{
              padding: '7px 12px',
              borderRadius: 'var(--radius-sm)',
              border: '1.5px solid var(--secondary)',
              background: 'var(--secondary-lighter)',
              flex: 1,
              minWidth: 190,
            }}
          >
            <Search size={14} style={{ color: 'var(--text-light)' }} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search records..."
              className="bg-transparent outline-none w-full"
              style={{ border: 'none', fontSize: 13, color: 'var(--text)' }}
            />
          </div>
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as typeof typeFilter)}
            className="select select-sm"
            style={{ border: '1.5px solid var(--secondary)', background: 'var(--surface)', color: 'var(--text)' }}
          >
            <option value="all">All types</option>
            <option value="income">Income</option>
            <option value="expense">Expense</option>
          </select>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="select select-sm"
            style={{ border: '1.5px solid var(--secondary)', background: 'var(--surface)', color: 'var(--text)' }}
          >
            <option value="all">All categories</option>
            {categories.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>

        {loading && (
          <div className="text-center py-14">
            <span className="loading loading-spinner loading-md" style={{ color: 'var(--primary)' }} />
            <p className="mt-2 text-sm" style={{ color: 'var(--text-lighter)' }}>Loading finance records...</p>
          </div>
        )}

        {!loading && error && (
          <div className="text-center py-12 px-4">
            <p className="text-sm mb-4" style={{ color: 'var(--text-light)' }}>{error}</p>
            <button onClick={() => void load()} className="btn btn-sm text-white border-none" style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))' }}>
              Retry
            </button>
          </div>
        )}

        {!loading && !error && filtered.length === 0 && (
          <div className="text-center py-14 px-4" style={{ color: 'var(--text-lighter)', fontSize: 13 }}>
            {rows.length === 0 ? 'No finance records yet — add the first one.' : 'No records match your search or filters.'}
          </div>
        )}

        {!loading && !error && filtered.length > 0 && (
          <>
            {/* Desktop table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="table table-sm">
                <thead>
                  <tr style={{ color: 'var(--text-light)' }}>
                    <th>Date</th>
                    <th>Record</th>
                    <th>Category</th>
                    <th>Type</th>
                    <th className="text-right">Amount</th>
                    <th>Recorded by</th>
                    <th className="text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((r) => (
                    <tr key={r.id} style={{ borderBottom: '1px solid var(--surface)' }}>
                      <td style={{ fontSize: 12, color: 'var(--text-light)', whiteSpace: 'nowrap' }}>{dateLabel(r.record_date)}</td>
                      <td>
                        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--accent)' }}>{r.title}</div>
                        {r.reference && <div style={{ fontSize: 11, color: 'var(--text-lighter)' }}>Ref: {r.reference}</div>}
                      </td>
                      <td style={{ fontSize: 12, color: 'var(--text-light)' }}>{r.category}</td>
                      <td>
                        <span
                          className="badge badge-sm"
                          style={{
                            background: r.type === 'income' ? 'rgba(52,211,153,0.15)' : 'rgba(248,113,113,0.15)',
                            color: r.type === 'income' ? '#16a34a' : '#dc2626',
                            border: 'none',
                            textTransform: 'capitalize',
                          }}
                        >
                          {r.type}
                        </span>
                      </td>
                      <td
                        className="text-right"
                        style={{ fontSize: 13, fontWeight: 700, color: r.type === 'income' ? '#16a34a' : '#dc2626', whiteSpace: 'nowrap' }}
                      >
                        {r.type === 'income' ? '+' : '−'}{money(r.amount)}
                      </td>
                      <td style={{ fontSize: 12, color: 'var(--text-light)' }}>{r.created_by_name}</td>
                      <td>
                        <div className="flex justify-end gap-1">
                          <button
                            onClick={() => setForm(fromRecord(r))}
                            className="btn btn-ghost btn-xs btn-square"
                            title="Edit record"
                            aria-label={`Edit ${r.title}`}
                          >
                            <Pencil size={14} />
                          </button>
                          <button
                            onClick={() => setDeleteTarget(r)}
                            className="btn btn-ghost btn-xs btn-square"
                            style={{ color: '#dc2626' }}
                            title="Delete record"
                            aria-label={`Delete ${r.title}`}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Phone cards */}
            <div className="md:hidden">
              {filtered.map((r) => (
                <div key={r.id} className="p-4" style={{ borderBottom: '1px solid var(--surface)' }}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)' }}>{r.title}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-lighter)', marginTop: 2 }}>
                        {dateLabel(r.record_date)} · {r.category}
                      </div>
                    </div>
                    <span
                      className="badge badge-sm shrink-0"
                      style={{
                        background: r.type === 'income' ? 'rgba(52,211,153,0.15)' : 'rgba(248,113,113,0.15)',
                        color: r.type === 'income' ? '#16a34a' : '#dc2626',
                        border: 'none',
                        textTransform: 'capitalize',
                      }}
                    >
                      {r.type}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 mt-3">
                    <span style={{ fontSize: 14, fontWeight: 800, color: r.type === 'income' ? '#16a34a' : '#dc2626' }}>
                      {r.type === 'income' ? '+' : '−'}{money(r.amount)}
                    </span>
                    <div className="flex gap-1">
                      <button onClick={() => setForm(fromRecord(r))} className="btn btn-ghost btn-xs btn-square" aria-label={`Edit ${r.title}`}>
                        <Pencil size={14} />
                      </button>
                      <button onClick={() => setDeleteTarget(r)} className="btn btn-ghost btn-xs btn-square" style={{ color: '#dc2626' }} aria-label={`Delete ${r.title}`}>
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                  {r.reference && <div style={{ fontSize: 11, color: 'var(--text-lighter)', marginTop: 4 }}>Ref: {r.reference}</div>}
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-5 px-4 py-3" style={{ borderTop: '1px solid var(--surface)', fontSize: 12 }}>
              <span style={{ color: 'var(--text-light)' }}>
                Income <strong style={{ color: '#16a34a' }}>{money(filteredTotals.income)}</strong>
              </span>
              <span style={{ color: 'var(--text-light)' }}>
                Expenses <strong style={{ color: '#dc2626' }}>{money(filteredTotals.expense)}</strong>
              </span>
              <span style={{ color: 'var(--text-light)' }}>
                Net <strong style={{ color: 'var(--accent)' }}>{money(filteredTotals.balance)}</strong>
              </span>
              <span style={{ color: 'var(--text-lighter)' }}>{filtered.length} of {rows.length} records</span>
            </div>
          </>
        )}
      </div>

      {form && (
        <div style={overlayStyle} role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) setForm(null); }}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={form.id ? 'Edit finance record' : 'Add finance record'}
            className="bg-base-100 w-full max-w-lg"
            style={{
              borderRadius: 'var(--radius-lg)',
              border: '1px solid var(--surface-border)',
              boxShadow: 'var(--shadow-lg)',
              overflow: 'hidden',
              maxHeight: '92vh',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div className="flex items-center justify-between px-5 py-4" style={{ borderBottom: '1px solid var(--surface)' }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 8 }}>
                <Receipt size={16} /> {form.id ? 'Edit Finance Record' : 'Add Finance Record'}
              </div>
              <button
                onClick={() => setForm(null)}
                className="btn btn-ghost btn-sm btn-circle"
                style={{ color: 'var(--text-light)' }}
                aria-label="Close"
                disabled={saving}
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-5 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label style={labelStyle} htmlFor="finance-title">Title</label>
                <input
                  id="finance-title"
                  style={fieldStyle}
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                  placeholder="e.g. Semester 2 tuition fees"
                  maxLength={120}
                />
              </div>

              <div>
                <label style={labelStyle} htmlFor="finance-type">Type</label>
                <select
                  id="finance-type"
                  style={fieldStyle}
                  value={form.type}
                  onChange={(e) => setForm({ ...form, type: e.target.value as FinanceRecordType })}
                >
                  <option value="income">Income</option>
                  <option value="expense">Expense</option>
                </select>
              </div>

              <div>
                <label style={labelStyle} htmlFor="finance-category">Category</label>
                <select
                  id="finance-category"
                  style={fieldStyle}
                  value={form.category}
                  onChange={(e) => setForm({ ...form, category: e.target.value })}
                >
                  {categories.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>

              <div>
                <label style={labelStyle} htmlFor="finance-amount">Amount (MMK)</label>
                <input
                  id="finance-amount"
                  style={fieldStyle}
                  type="number"
                  min="0"
                  step="0.01"
                  inputMode="decimal"
                  value={form.amount}
                  onChange={(e) => setForm({ ...form, amount: e.target.value })}
                  placeholder="0"
                />
              </div>

              <div>
                <label style={labelStyle} htmlFor="finance-date">Date</label>
                <input
                  id="finance-date"
                  style={fieldStyle}
                  type="date"
                  value={form.recordDate}
                  onChange={(e) => setForm({ ...form, recordDate: e.target.value })}
                />
              </div>

              <div className="sm:col-span-2">
                <label style={labelStyle} htmlFor="finance-reference">Reference (optional)</label>
                <input
                  id="finance-reference"
                  style={fieldStyle}
                  value={form.reference}
                  onChange={(e) => setForm({ ...form, reference: e.target.value })}
                  placeholder="e.g. INV-2026-0042"
                  maxLength={80}
                />
              </div>

              <div className="sm:col-span-2">
                <label style={labelStyle} htmlFor="finance-description">Description (optional)</label>
                <textarea
                  id="finance-description"
                  style={{ ...fieldStyle, minHeight: 80, resize: 'vertical', fontFamily: 'inherit' }}
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Notes about this record..."
                  maxLength={500}
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 px-5 py-4" style={{ borderTop: '1px solid var(--surface)' }}>
              <button onClick={() => setForm(null)} className="btn btn-ghost btn-sm" disabled={saving}>
                Cancel
              </button>
              <button
                onClick={() => void save()}
                className="btn btn-sm gap-1.5 border-none text-white"
                style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))' }}
                disabled={saving}
              >
                {saving ? <Loader2 size={14} className="animate-spin" /> : null}
                {saving ? 'Saving...' : form.id ? 'Save Changes' : 'Add Record'}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div style={overlayStyle} role="presentation">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Delete finance record"
            className="bg-base-100 w-full max-w-sm p-5"
            style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-lg)' }}
          >
            <div className="flex items-center gap-2 mb-2" style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)' }}>
              <Trash2 size={16} style={{ color: '#dc2626' }} /> Delete finance record?
            </div>
            <p style={{ fontSize: 13, color: 'var(--text-light)', lineHeight: 1.5 }}>
              “{deleteTarget.title}” ({money(deleteTarget.amount)}) will be permanently removed. This cannot be undone.
            </p>
            <div className="flex justify-end gap-2 mt-5">
              <button onClick={() => setDeleteTarget(null)} className="btn btn-ghost btn-sm" disabled={deleting}>
                Cancel
              </button>
              <button
                onClick={() => void remove()}
                className="btn btn-sm gap-1.5 border-none text-white"
                style={{ background: 'linear-gradient(#dc2626, #b91c1c)' }}
                disabled={deleting}
              >
                {deleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                {deleting ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
