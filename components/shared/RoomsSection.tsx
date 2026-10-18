'use client';

import { useCallback, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  getRooms,
  createRoom,
  updateRoom,
  deleteRoom,
  type RoomRecord,
  type RoomRequest,
  type RoomType,
  type Building,
} from '@/components/shared/api';
import DataTable from '@/components/shared/DataTable';
import { useSession } from '@/components/shared/session';
import { useUniversityData } from '@/components/shared/useUniversityData';
import {
  Users,
  Search,
  Plus,
  Check,
  X,
  Ban,
  DoorOpen,
  Pencil,
  Trash2,
  FlaskConical,
  Building2,
} from 'lucide-react';

/**
 * Shared rooms directory / manager. Admins get create, edit, activate and
 * delete; every other authenticated role gets a read-only directory (the
 * `/api/rooms` GET allows any authenticated user).
 */
export default function RoomsSection() {
  const { user: session } = useSession();
  const isAdmin = session?.role === 'admin';

  const [search, setSearch] = useState('');
  const [buildingFilter, setBuildingFilter] = useState<'ALL' | Building>('ALL');
  const [typeFilter, setTypeFilter] = useState<'ALL' | RoomType>('ALL');
  const [showInactive, setShowInactive] = useState(true);

  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<RoomRecord | null>(null);
  const [form, setForm] = useState<RoomRequest>({
    roomNumber: '',
    roomType: 'CLASS',
    building: 'MAIN',
    capacity: 40,
    isActive: true,
  });
  const [saving, setSaving] = useState(false);

  // Rooms change rarely; a long poll still keeps the directory fresh without
  // hammering the server (see useUniversityData).
  const { data, loading, error, mutate } = useUniversityData<RoomRecord[]>(
    useCallback(() => getRooms(), []),
    60000
  );
  const rooms = useMemo(() => data ?? [], [data]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rooms
      .filter(
        (r) =>
          (buildingFilter === 'ALL' || r.building === buildingFilter) &&
          (typeFilter === 'ALL' || r.roomType === typeFilter) &&
          (showInactive || r.isActive) &&
          (!q || r.roomNumber.toLowerCase().includes(q))
      )
      .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
  }, [rooms, search, buildingFilter, typeFilter, showInactive]);

  const stats = useMemo(() => {
    const active = rooms.filter((r) => r.isActive);
    return {
      total: rooms.length,
      classRooms: active.filter((r) => r.roomType === 'CLASS').length,
      labs: active.filter((r) => r.roomType === 'LAB').length,
      seats: active.reduce((sum, r) => sum + r.capacity, 0),
    };
  }, [rooms]);

  const openCreate = () => {
    setEditing(null);
    setForm({ roomNumber: '', roomType: 'CLASS', building: 'MAIN', capacity: 40, isActive: true });
    setShowForm(true);
  };

  const openEdit = (room: RoomRecord) => {
    setEditing(room);
    setForm({
      roomNumber: room.roomNumber,
      roomType: room.roomType,
      building: room.building,
      capacity: room.capacity,
      isActive: room.isActive,
    });
    setShowForm(true);
  };

  const save = async () => {
    const roomNumber = form.roomNumber.trim().toUpperCase();
    if (!roomNumber) {
      toast.error('Room number is required');
      return;
    }
    if (!Number.isFinite(form.capacity) || form.capacity < 1) {
      toast.error('Capacity must be a positive number');
      return;
    }
    setSaving(true);
    try {
      const payload: RoomRequest = { ...form, roomNumber };
      if (editing) {
        const updated = await updateRoom(editing.roomId, payload);
        mutate((prev) => (prev ? prev.map((r) => (r.roomId === updated.roomId ? updated : r)) : prev));
        toast.success(`Room ${updated.roomNumber} updated`);
      } else {
        const created = await createRoom(payload);
        mutate((prev) => (prev ? [...prev, created] : [created]));
        toast.success(`Room ${created.roomNumber} created`);
      }
      setShowForm(false);
      setEditing(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to save room');
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (room: RoomRecord) => {
    try {
      const updated = await updateRoom(room.roomId, { isActive: !room.isActive });
      mutate((prev) => (prev ? prev.map((r) => (r.roomId === updated.roomId ? updated : r)) : prev));
      toast.success(`${updated.roomNumber} ${updated.isActive ? 'activated' : 'deactivated'}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to update room');
    }
  };

  const remove = async (room: RoomRecord) => {
    if (!window.confirm(`Delete room ${room.roomNumber}? This cannot be undone.`)) return;
    try {
      await deleteRoom(room.roomId);
      mutate((prev) => (prev ? prev.filter((r) => r.roomId !== room.roomId) : prev));
      toast.success(`Room ${room.roomNumber} deleted`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to delete room');
    }
  };

  const kpis = [
    { label: 'Total Rooms', value: stats.total, icon: <DoorOpen size={18} /> },
    { label: 'Classrooms', value: stats.classRooms, icon: <Building2 size={18} /> },
    { label: 'Laboratories', value: stats.labs, icon: <FlaskConical size={18} /> },
    { label: 'Total Seats', value: stats.seats, icon: <Users size={18} /> },
  ];

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 18, gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', marginBottom: 4 }}>Rooms</h1>
          <p style={{ fontSize: 14, color: 'var(--text-light)' }}>
            Teaching spaces available to the timetable planner
          </p>
        </div>
        {isAdmin && (
          <button
            onClick={openCreate}
            style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '8px 16px', fontSize: 13, fontWeight: 600, border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}
          >
            <Plus size={14} /> Add Room
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4" style={{ marginBottom: 18 }}>
        {kpis.map((kpi) => (
          <div key={kpi.label} className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', padding: 18, border: '1px solid var(--surface-strong)', boxShadow: 'var(--shadow-sm)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-light)', marginBottom: 10 }}>
              <span style={{ width: 34, height: 34, borderRadius: 'var(--radius-md)', background: 'var(--secondary-lighter)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{kpi.icon}</span>
              <span style={{ fontSize: 12, fontWeight: 600 }}>{kpi.label}</span>
            </div>
            <div style={{ fontSize: 26, fontWeight: 800, color: 'var(--accent)', letterSpacing: '-0.5px' }}>{kpi.value}</div>
          </div>
        ))}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--divider)', padding: '9px 16px', borderRadius: 'var(--radius-md)', border: '1.5px solid var(--secondary)', flex: 1, maxWidth: 320 }}>
          <Search size={14} style={{ color: 'var(--text-lighter)' }} />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by room number..."
            style={{ border: 'none', background: 'none', outline: 'none', fontSize: 13, width: '100%', color: 'var(--text)', fontWeight: 500 }}
          />
        </div>
        <select
          value={buildingFilter}
          onChange={(e) => setBuildingFilter(e.target.value as 'ALL' | Building)}
          style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 150 }}
        >
          <option value="ALL">All Buildings</option>
          <option value="MAIN">Main Building</option>
          <option value="NEW">New Building</option>
        </select>
        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as 'ALL' | RoomType)}
          style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 150 }}
        >
          <option value="ALL">All Types</option>
          <option value="CLASS">Classroom</option>
          <option value="LAB">Laboratory</option>
        </select>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-light)', fontWeight: 500, cursor: 'pointer' }}>
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
          Show inactive
        </label>
      </div>

      {loading && !rooms.length && <div style={{ fontSize: 13, color: 'var(--text-light)', marginBottom: 12 }}>Loading...</div>}
      {error && !rooms.length && <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 12 }}>University server unreachable — retrying…</div>}
      {!loading && !error && filtered.length === 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', padding: 40, textAlign: 'center', color: 'var(--text-lighter)', fontSize: 14 }}>
          No rooms match your filters
        </div>
      )}

      {filtered.length > 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
          <div style={{ padding: '16px 22px' }}>
            <DataTable
              columns={[
                {
                  key: 'roomNumber',
                  label: 'Room',
                  render: (_, row: RoomRecord) => (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <div style={{ width: 34, height: 34, borderRadius: 'var(--radius-md)', background: 'var(--secondary-lighter)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--primary)' }}>
                        {row.roomType === 'LAB' ? <FlaskConical size={16} /> : <DoorOpen size={16} />}
                      </div>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)' }}>{row.roomNumber}</div>
                    </div>
                  ),
                },
                {
                  key: 'roomType',
                  label: 'Type',
                  render: (v: RoomType) => (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, padding: '3px 10px', borderRadius: 20, fontWeight: 700, letterSpacing: '0.3px', textTransform: 'uppercase', background: v === 'LAB' ? 'rgba(107,33,168,0.15)' : 'rgba(30,64,175,0.15)', color: v === 'LAB' ? '#6b21a8' : '#1e40af' }}>
                      {v === 'LAB' ? 'Laboratory' : 'Classroom'}
                    </span>
                  ),
                },
                {
                  key: 'building',
                  label: 'Building',
                  render: (v: Building) => (v === 'NEW' ? 'New Building' : 'Main Building'),
                },
                {
                  key: 'capacity',
                  label: 'Capacity',
                  render: (v: number) => `${v} seats`,
                },
                {
                  key: 'isActive',
                  label: 'Status',
                  render: (v: boolean) => (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, padding: '3px 10px', borderRadius: 20, fontWeight: 700, letterSpacing: '0.3px', textTransform: 'uppercase', background: v ? 'rgba(34,197,94,0.15)' : 'rgba(148,163,184,0.2)', color: v ? '#166534' : '#64748b' }}>
                      {v ? 'Active' : 'Inactive'}
                    </span>
                  ),
                },
                {
                  key: 'actions',
                  label: '',
                  render: (_, row: RoomRecord) =>
                    isAdmin ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'flex-end' }}>
                        <button onClick={() => openEdit(row)} title="Edit" style={{ background: 'transparent', color: 'var(--text-light)', border: 'none', cursor: 'pointer', padding: 4, display: 'flex' }}><Pencil size={14} /></button>
                        <button onClick={() => void toggleActive(row)} title={row.isActive ? 'Deactivate' : 'Activate'} style={{ background: 'transparent', color: 'var(--text-light)', border: 'none', cursor: 'pointer', padding: 4, display: 'flex' }}>{row.isActive ? <Ban size={14} /> : <Check size={14} />}</button>
                        <button onClick={() => void remove(row)} title="Delete" style={{ background: 'transparent', color: 'var(--warning)', border: 'none', cursor: 'pointer', padding: 4, display: 'flex' }}><Trash2 size={14} /></button>
                      </div>
                    ) : null,
                },
              ]}
              data={filtered}
            />
          </div>
        </div>
      )}

      {showForm && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 20 }} onClick={() => !saving && setShowForm(false)}>
          <div className="bg-base-100" style={{ borderRadius: 'var(--radius-lg)', width: '100%', maxWidth: 440, boxShadow: 'var(--shadow-lg)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 22px', borderBottom: '1px solid var(--surface)' }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--accent)' }}>{editing ? `Edit ${editing.roomNumber}` : 'Add Room'}</div>
              <button onClick={() => !saving && setShowForm(false)} style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--text-light)', display: 'flex' }}><X size={18} /></button>
            </div>
            <div style={{ padding: '18px 22px' }}>
              <div style={{ marginBottom: 14 }}>
                <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Room Number</label>
                <input type="text" value={form.roomNumber} onChange={(e) => setForm((p) => ({ ...p, roomNumber: e.target.value }))} placeholder="e.g. M101" style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }} />
              </div>
              <div style={{ display: 'flex', gap: 12, marginBottom: 14 }}>
                <div style={{ flex: 1 }}>
                  <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Type</label>
                  <select value={form.roomType} onChange={(e) => setForm((p) => ({ ...p, roomType: e.target.value as RoomType }))} style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }}>
                    <option value="CLASS">Classroom</option>
                    <option value="LAB">Laboratory</option>
                  </select>
                </div>
                <div style={{ flex: 1 }}>
                  <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Building</label>
                  <select value={form.building} onChange={(e) => setForm((p) => ({ ...p, building: e.target.value as Building }))} style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }}>
                    <option value="MAIN">Main Building</option>
                    <option value="NEW">New Building</option>
                  </select>
                </div>
              </div>
              <div style={{ marginBottom: 14 }}>
                <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Capacity (seats)</label>
                <input type="number" min={1} value={form.capacity} onChange={(e) => setForm((p) => ({ ...p, capacity: Number(e.target.value) }))} style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }} />
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-light)', fontWeight: 500, cursor: 'pointer' }}>
                <input type="checkbox" checked={form.isActive ?? true} onChange={(e) => setForm((p) => ({ ...p, isActive: e.target.checked }))} />
                Active (available for scheduling)
              </label>
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', padding: '0 22px 20px' }}>
              <button onClick={() => !saving && setShowForm(false)} style={{ background: 'transparent', color: 'var(--text-light)', borderRadius: 'var(--radius-sm)', padding: '10px 20px', fontSize: 13, fontWeight: 600, cursor: 'pointer', border: 'none' }}>Cancel</button>
              <button onClick={() => void save()} disabled={saving} style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '10px 20px', fontSize: 13, fontWeight: 600, border: 'none', cursor: saving ? 'default' : 'pointer', opacity: saving ? 0.7 : 1 }}>
                {saving ? 'Saving…' : editing ? 'Save Changes' : 'Create Room'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
