'use client';

import { useCallback, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  getRooms,
  createRoom,
  updateRoom,
  deleteRoom,
  getSectionRooms,
  updateSectionRoom,
  type RoomRecord,
  type RoomRequest,
  type RoomType,
  type Building,
  type SectionRoomRecord,
  type SectionRoomSource,
} from '@/components/shared/api';
import DataTable from '@/components/shared/DataTable';
import ConfirmDialog from '@/components/shared/ConfirmDialog';
import { useSession } from '@/components/shared/session';
import { useUniversityData } from '@/components/shared/useUniversityData';
import { ROOM_TYPE_LABEL, ROOM_CAPACITY_BY_TYPE } from '@/lib/rooms';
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
  Presentation,
  Home,
} from 'lucide-react';

/** Badge colours per room type (LAB purple, THEATRE teal, CLASS blue). */
const ROOM_TYPE_BADGE: Record<RoomType, { background: string; color: string }> = {
  CLASS: { background: 'rgba(30,64,175,0.15)', color: '#1e40af' },
  LAB: { background: 'rgba(107,33,168,0.15)', color: '#6b21a8' },
  PRACTICAL_LAB: { background: 'rgba(217,119,6,0.16)', color: '#b45309' },
  LANGUAGE_LAB: { background: 'rgba(236,72,153,0.15)', color: '#be185d' },
  THEATRE: { background: 'rgba(13,148,136,0.15)', color: '#0f766e' },
};

/** Badge colours for a home room's source. */
const SECTION_ROOM_SOURCE_BADGE: Record<SectionRoomSource, { label: string; background: string; color: string }> = {
  CONFIGURED: { label: 'Configured', background: 'rgba(30,64,175,0.15)', color: '#1e40af' },
  DEFAULT: { label: 'Default', background: 'rgba(148,163,184,0.2)', color: '#475569' },
  MISSING: { label: 'Missing', background: 'rgba(245,158,11,0.18)', color: '#92400e' },
};

const sourceBadgeStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  fontSize: 11,
  padding: '3px 10px',
  borderRadius: 20,
  fontWeight: 700,
  letterSpacing: '0.3px',
};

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
    capacity: ROOM_CAPACITY_BY_TYPE.CLASS,
    isActive: true,
  });
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<RoomRecord | null>(null);

  // Rooms change rarely; a long poll still keeps the directory fresh without
  // hammering the server (see useUniversityData).
  const { data, loading, error, mutate } = useUniversityData<RoomRecord[]>(
    useCallback(() => getRooms(), []),
    60000
  );
  const rooms = useMemo(() => data ?? [], [data]);

  // Section home rooms — one exclusive classroom per (semester, section).
  const [homeEditing, setHomeEditing] = useState<SectionRoomRecord | null>(null);
  const [homeRoomId, setHomeRoomId] = useState('');
  const [homeSaving, setHomeSaving] = useState(false);
  const {
    data: homeData,
    loading: homeLoading,
    error: homeError,
    refresh: refreshHome,
  } = useUniversityData<SectionRoomRecord[]>(
    useCallback(() => getSectionRooms(), []),
    60000
  );
  const homeRooms = useMemo(() => homeData ?? [], [homeData]);
  const homeStats = useMemo(() => {
    return {
      configured: homeRooms.filter((row) => row.source === 'CONFIGURED').length,
      defaults: homeRooms.filter((row) => row.source === 'DEFAULT').length,
      missing: homeRooms.filter((row) => row.source === 'MISSING').length,
    };
  }, [homeRooms]);

  const homeCandidates = useMemo(() => {
    if (!homeEditing) return [];
    const building: Building = homeEditing.semesterNo <= 4 ? 'NEW' : 'MAIN';
    return rooms
      .filter((room) => room.roomType === 'CLASS' && room.isActive && room.building === building)
      .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
  }, [rooms, homeEditing]);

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
      theatres: active.filter((r) => r.roomType === 'THEATRE').length,
      seats: active.reduce((sum, r) => sum + r.capacity, 0),
    };
  }, [rooms]);

  const openCreate = () => {
    setEditing(null);
    setForm({
      roomNumber: '',
      roomType: 'CLASS',
      building: 'MAIN',
      capacity: ROOM_CAPACITY_BY_TYPE.CLASS,
      isActive: true,
    });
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

  const confirmRemove = async () => {
    const room = deleteTarget;
    if (!room) return;
    try {
      await deleteRoom(room.roomId);
      mutate((prev) => (prev ? prev.filter((r) => r.roomId !== room.roomId) : prev));
      toast.success(`Room ${room.roomNumber} deleted`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to delete room');
    } finally {
      setDeleteTarget(null);
    }
  };

  const openHomeEdit = (row: SectionRoomRecord) => {
    setHomeEditing(row);
    setHomeRoomId(row.roomId ?? '');
  };

  const saveHomeRoom = async () => {
    if (!homeEditing) return;
    if (!homeRoomId) {
      toast.error('Choose a classroom');
      return;
    }
    setHomeSaving(true);
    try {
      await updateSectionRoom({
        semesterId: homeEditing.semesterId,
        sectionId: homeEditing.sectionId,
        roomId: homeRoomId,
      });
      // A new override can move another section's default room, so reload the
      // whole mapping instead of patching one row.
      await refreshHome();
      toast.success(
        `Semester ${homeEditing.semesterNo} / Section ${homeEditing.sectionName} home room updated`
      );
      setHomeEditing(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to update home room');
    } finally {
      setHomeSaving(false);
    }
  };

  const kpis = [
    { label: 'Total Rooms', value: stats.total, icon: <DoorOpen size={18} /> },
    { label: 'Classrooms', value: stats.classRooms, icon: <Building2 size={18} /> },
    { label: 'Laboratories', value: stats.labs, icon: <FlaskConical size={18} /> },
    { label: 'Theatres', value: stats.theatres, icon: <Presentation size={18} /> },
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

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-4" style={{ marginBottom: 18 }}>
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
          <option value="PRACTICAL_LAB">Practical Lab</option>
          <option value="LANGUAGE_LAB">Language Lab</option>
          <option value="THEATRE">Theatre</option>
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
                        {row.roomType === 'LAB' || row.roomType === 'PRACTICAL_LAB' || row.roomType === 'LANGUAGE_LAB' ? <FlaskConical size={16} /> : row.roomType === 'THEATRE' ? <Presentation size={16} /> : <DoorOpen size={16} />}
                      </div>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)' }}>{row.roomNumber}</div>
                    </div>
                  ),
                },
                {
                  key: 'roomType',
                  label: 'Type',
                  render: (v: RoomType) => (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, padding: '3px 10px', borderRadius: 20, fontWeight: 700, letterSpacing: '0.3px', textTransform: 'uppercase', background: ROOM_TYPE_BADGE[v].background, color: ROOM_TYPE_BADGE[v].color }}>
                      {ROOM_TYPE_LABEL[v]}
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
                        <button onClick={() => setDeleteTarget(row)} title="Delete" style={{ background: 'transparent', color: 'var(--warning)', border: 'none', cursor: 'pointer', padding: 4, display: 'flex' }}><Trash2 size={14} /></button>
                      </div>
                    ) : null,
                },
              ]}
              data={filtered}
            />
          </div>
        </div>
      )}

      <div style={{ marginTop: 26 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
          <div>
            <h2 style={{ fontSize: 18, fontWeight: 700, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
              <Home size={18} /> Section Home Rooms
            </h2>
            <p style={{ fontSize: 13, color: 'var(--text-light)', maxWidth: 760 }}>
              Every non-combined lecture is placed in its section&apos;s home classroom. Combined classes
              use a theatre; laboratory sessions use one of the four laboratories (M106&ndash;M109), with
              the same lab preferred for all sessions of a course. Defaults are deterministic and can be overridden by an admin.
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ ...sourceBadgeStyle, ...SECTION_ROOM_SOURCE_BADGE.CONFIGURED }}>
              {homeStats.configured} configured
            </span>
            <span style={{ ...sourceBadgeStyle, ...SECTION_ROOM_SOURCE_BADGE.DEFAULT }}>
              {homeStats.defaults} default
            </span>
            <span style={{ ...sourceBadgeStyle, ...SECTION_ROOM_SOURCE_BADGE.MISSING }}>
              {homeStats.missing} missing
            </span>
          </div>
        </div>

        {homeLoading && !homeRooms.length && (
          <div style={{ fontSize: 13, color: 'var(--text-light)', marginBottom: 12 }}>Loading home rooms...</div>
        )}
        {homeError && !homeRooms.length && (
          <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 12 }}>
            Home-room mapping unavailable — retrying…
          </div>
        )}

        {homeRooms.length > 0 && (
          <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
            <div style={{ padding: '16px 22px' }}>
              <DataTable
                columns={[
                  {
                    key: 'semesterNo',
                    label: 'Semester',
                    render: (v: number) => `Semester ${v}`,
                  },
                  {
                    key: 'sectionName',
                    label: 'Section',
                    render: (v: string) => <span style={{ fontWeight: 700, color: 'var(--accent)' }}>Section {v}</span>,
                  },
                  {
                    key: 'roomNumber',
                    label: 'Home Room',
                    render: (_, row: SectionRoomRecord) =>
                      row.roomNumber ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <DoorOpen size={14} style={{ color: 'var(--primary)' }} />
                          <span style={{ fontWeight: 700 }}>{row.roomNumber}</span>
                          {row.capacity !== null && (
                            <span style={{ fontSize: 11, color: 'var(--text-lighter)' }}>{row.capacity} seats</span>
                          )}
                        </div>
                      ) : (
                        <span style={{ fontSize: 12, color: 'var(--warning)', fontWeight: 600 }}>Unassigned</span>
                      ),
                  },
                  {
                    key: 'building',
                    label: 'Building',
                    render: (v: Building) => (v === 'NEW' ? 'New Building' : 'Main Building'),
                  },
                  {
                    key: 'source',
                    label: 'Source',
                    render: (v: SectionRoomSource) => {
                      const badge = SECTION_ROOM_SOURCE_BADGE[v];
                      return (
                        <span style={{ ...sourceBadgeStyle, background: badge.background, color: badge.color }}>
                          {badge.label}
                        </span>
                      );
                    },
                  },
                  {
                    key: 'actions',
                    label: '',
                    render: (_, row: SectionRoomRecord) =>
                      isAdmin ? (
                        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                          <button
                            onClick={() => openHomeEdit(row)}
                            title="Change home room"
                            style={{ background: 'transparent', color: 'var(--text-light)', border: 'none', cursor: 'pointer', padding: 4, display: 'flex' }}
                          >
                            <Pencil size={14} />
                          </button>
                        </div>
                      ) : null,
                  },
                ]}
                data={homeRooms}
              />
            </div>
          </div>
        )}
      </div>

      {homeEditing && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 20 }} onClick={() => !homeSaving && setHomeEditing(null)}>
          <div className="bg-base-100" style={{ borderRadius: 'var(--radius-lg)', width: '100%', maxWidth: 440, boxShadow: 'var(--shadow-lg)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 22px', borderBottom: '1px solid var(--surface)' }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--accent)' }}>
                Home Room — Semester {homeEditing.semesterNo} / Section {homeEditing.sectionName}
              </div>
              <button onClick={() => !homeSaving && setHomeEditing(null)} style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--text-light)', display: 'flex' }}><X size={18} /></button>
            </div>
            <div style={{ padding: '18px 22px' }}>
              <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Classroom</label>
              <select
                value={homeRoomId}
                onChange={(e) => setHomeRoomId(e.target.value)}
                style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }}
              >
                <option value="">Choose a classroom…</option>
                {homeCandidates.map((room) => (
                  <option key={room.roomId} value={room.roomId}>
                    {room.roomNumber} ({room.building === 'NEW' ? 'New' : 'Main'}, {room.capacity} seats)
                  </option>
                ))}
              </select>
              <div style={{ fontSize: 11.5, color: 'var(--text-lighter)', marginTop: 8 }}>
                Semester {homeEditing.semesterNo} uses the {homeEditing.semesterNo <= 4 ? 'New' : 'Main'} Building.
                A classroom can be the home room of only one section.
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', padding: '0 22px 20px' }}>
              <button onClick={() => !homeSaving && setHomeEditing(null)} style={{ background: 'transparent', color: 'var(--text-light)', borderRadius: 'var(--radius-sm)', padding: '10px 20px', fontSize: 13, fontWeight: 600, cursor: 'pointer', border: 'none' }}>Cancel</button>
              <button onClick={() => void saveHomeRoom()} disabled={homeSaving} style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '10px 20px', fontSize: 13, fontWeight: 600, border: 'none', cursor: homeSaving ? 'default' : 'pointer', opacity: homeSaving ? 0.7 : 1 }}>
                {homeSaving ? 'Saving…' : 'Save Home Room'}
              </button>
            </div>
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
                <input type="text" value={form.roomNumber} onChange={(e) => setForm((p) => ({ ...p, roomNumber: e.target.value }))} placeholder="e.g. MB-101" style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }} />
              </div>
              <div style={{ display: 'flex', gap: 12, marginBottom: 14 }}>
                <div style={{ flex: 1 }}>
                  <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Type</label>
                  <select value={form.roomType} onChange={(e) => { const roomType = e.target.value as RoomType; setForm((p) => ({ ...p, roomType, capacity: ROOM_CAPACITY_BY_TYPE[roomType] })); }} style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }}>
                    <option value="CLASS">Classroom</option>
                    <option value="LAB">Laboratory</option>
                    <option value="PRACTICAL_LAB">Practical Lab</option>
                    <option value="LANGUAGE_LAB">Language Lab</option>
                    <option value="THEATRE">Theatre</option>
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
                <div style={{ fontSize: 11, color: 'var(--text-lighter)', marginTop: 5 }}>
                  Policy: {ROOM_TYPE_LABEL[form.roomType]} rooms seat {ROOM_CAPACITY_BY_TYPE[form.roomType]} students.
                </div>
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

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete room"
        message={
          deleteTarget ? (
            <>
              Delete room <b>{deleteTarget.roomNumber}</b>? This cannot be undone.
            </>
          ) : (
            ''
          )
        }
        confirmLabel="Delete"
        tone="danger"
        onConfirm={confirmRemove}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
