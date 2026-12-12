'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { apiFetch, getGenerations, getTimetableTimeGrid, PERSISTED_PERIOD_LABELS, PERSISTED_LUNCH_LABEL } from '@/components/shared/api';
import type {
  StudentRecord, StaffRecord,
  ScheduleRecord, AcademicTermRecord,
  GenerationSessionResponse, UserRecord,
} from '@/components/shared/api';
import { useUniversityData } from '@/components/shared/useUniversityData';
import { academicYearLabel, filterDisplayTerms } from '@/components/shared/terms';
import WelcomeBar from '@/components/shared/WelcomeBar';
import StatCard from '@/components/shared/StatCard';
import MessageItem from '@/components/shared/MessageItem';
import DataTable from '@/components/shared/DataTable';
import ThemeSwitcher from '@/components/shared/ThemeSwitcher';
import { toast } from 'sonner';

import { useSession } from '@/components/shared/session';
import { useMyProfile } from '@/components/shared/useMyProfile';
import PendingPostApprovals from '@/components/shared/PendingPostApprovals';
import {
  Users, GraduationCap,
  CalendarDays, CalendarCheck,
  Coins, Search, MessageSquare,
  Plus, Download,
  Eye, BookOpen, Bell, MessageCircle, User, Ban,
  FlaskConical, DoorOpen,
} from 'lucide-react';
import {
  buildGridDays,
  groupSchedulesByCohort,
  periodGridColumn,
  sectionsOfSchedule,
  TIMETABLE_GRID_COLUMNS,
  TIMETABLE_LUNCH_COLUMN,
  TIMETABLE_PERIOD_HEADERS,
} from '@/components/shared/timetableGrid';
import {
  buildTimetableExportModel,
  buildTimetableWorkbook,
  timetableExportFileName,
} from '@/components/shared/timetableExport';
import {
  downloadWorkbook,
  loadSpreadsheet,
} from '@/components/shared/excelExport';
import TimetableExportPreview from '@/components/admin/TimetableExportPreview';
import type {
  StudentData, LecturerData,
  StaffData,
} from '@/components/shared/types';
export { default as FeedSection } from '@/components/shared/FeedSection';
export { default as MessagesSection } from '@/components/shared/MessagesSection';
export { default as ActivitySection } from '@/components/shared/ActivitySection';
export { default as LostFoundSection } from '@/components/shared/LostFoundSection';
export { default as AnnouncementsSection } from '@/components/shared/AnnouncementsSection';
export { default as RoomsSection } from '@/components/shared/RoomsSection';
import BlockedSection from '@/components/shared/BlockedSection';

const initialsOf = (name: string) =>
  name.trim().split(/\s+/).slice(0, 2).map((w) => (w[0] || '').toUpperCase()).join('');

const UPCOMING_NOW = Date.now();

const semesterLabel = (n: number) =>
  `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`;

const timeLabel = (ts: number) => {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(ts).toLocaleDateString();
};

/** Raw conversation row as returned by `/api/conversations`. */
interface AdminConversationRow {
  id: string;
  preview?: string | null;
  last_message_at?: number | null;
  participant_meta?: Array<{ email?: string; name?: string; initials?: string }>;
}

/** Conversation preview as rendered by the admin dashboard. */
interface AdminConversationPreview {
  id: string;
  preview: string;
  lastMessageAt: number;
  other: { name: string; initials: string };
}

/** Raw event row as returned by `/api/events`. */
interface AdminEventRow {
  id: string;
  title?: string | null;
  event_date: number;
  location?: string | null;
  category?: string | null;
}

interface AdminEventRegistrationCount {
  count: number;
}

export function Dashboard() {
  const { user: session } = useSession();
  const me = session?.email ?? '';
  
  const [conversations, setConversations] = useState<AdminConversationPreview[]>([]);
  const [convLoading, setConvLoading] = useState(true);
  const [events, setEvents] = useState<AdminEventRow[]>([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [registrations, setRegistrations] = useState<Record<string, AdminEventRegistrationCount>>({});
  
  useEffect(() => {
    async function loadConversations() {
      setConvLoading(true);
      try {
        const data = await apiFetch<AdminConversationRow[]>(`/api/conversations?user=${encodeURIComponent(me)}`);
        setConversations(
          (data ?? []).map((row) => {
            // The API returns the raw participant list — pick the other party.
            const otherMeta =
              (row.participant_meta ?? []).find(
                (p) => (p.email ?? '').toLowerCase() !== me.toLowerCase()
              ) ?? row.participant_meta?.[0];
            return {
              id: row.id,
              preview: row.preview ?? '',
              lastMessageAt: Number(row.last_message_at ?? 0),
              other: {
                name: otherMeta?.name ?? '',
                initials: otherMeta?.initials ?? '',
              },
            };
          })
        );
      } catch (e) {
        console.error('Failed to load conversations:', e);
      } finally {
        setConvLoading(false);
      }
    }
    loadConversations();
  }, [me]);
  
  useEffect(() => {
    async function loadEvents() {
      setEventsLoading(true);
      try {
        const data = await apiFetch<AdminEventRow[]>('/api/events');
        setEvents(data ?? []);
      } catch (e) {
        console.error('Failed to load events:', e);
      } finally {
        setEventsLoading(false);
      }
    }
    loadEvents();
  }, []);
  
  useEffect(() => {
    async function loadRegistrations() {
      if (events.length === 0) return;
      try {
        const eventIds = events.map((e) => e.id).join(',');
        const rows = await apiFetch<Array<{ event_id: string }>>(
          `/api/events/registrations?eventIds=${encodeURIComponent(eventIds)}`
        );
        const countsByEvent: Record<string, AdminEventRegistrationCount> = {};
        for (const row of rows ?? []) {
          if (!row?.event_id) continue;
          countsByEvent[row.event_id] = {
            count: (countsByEvent[row.event_id]?.count ?? 0) + 1,
          };
        }
        setRegistrations(countsByEvent);
      } catch (e) {
        console.error('Failed to load registrations:', e);
      }
    }
    loadRegistrations();
  }, [events]);
  
  const upcomingEvents = useMemo(
    () => (events ?? []).filter((e) => e.event_date >= UPCOMING_NOW).slice(0, 3),
    [events]
  );
  const { data: users, loading: usersLoading } = useUniversityData<UserRecord[]>(
    useCallback(() => apiFetch<UserRecord[]>('/api/users'), [])
  );
  const counts = useMemo(() => {
    const list = users ?? [];
    return {
      students: list.filter((u) => u.roleName === 'STUDENT').length,
      staff: list.filter((u) => u.roleName === 'STAFF').length,
      admins: list.filter((u) => u.roleName === 'SYSTEM_ADMIN').length,
      total: list.length,
    };
  }, [users]);

  return (
    <div>
      <WelcomeBar name="Admin Team" subtitle="University management dashboard overview" />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-5">
        <StatCard icon={<Users size={20} />} iconBgClass="bg-primary/10 text-primary" value={usersLoading ? '—' : counts.students} label="Total Students" trend={usersLoading ? 'Loading...' : 'Active accounts'} />
        <StatCard icon={<GraduationCap size={20} />} iconBgClass="bg-info/10 text-info" value={usersLoading ? '—' : counts.staff} label="Lecturers & Staff" trend={usersLoading ? 'Loading...' : 'Active accounts'} />
        <StatCard icon={<BookOpen size={20} />} iconBgClass="bg-warning/10 text-warning" value={usersLoading ? '—' : counts.admins} label="System Admins" trend={usersLoading ? 'Loading...' : 'Active accounts'} />
        <StatCard icon={<Coins size={20} />} iconBgClass="bg-success/10 text-success" value={usersLoading ? '—' : counts.total} label="Total Users" trend={usersLoading ? 'Loading...' : 'All active'} />
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-[1.55fr_1fr] gap-5">
        <div>
          <PendingPostApprovals viewAllHref="/admin/moderation" />
        </div>
        <div className="flex flex-col gap-5">
          <div className="liquid-glass-card overflow-hidden shrink-0" style={{ borderRadius: 'var(--radius-lg)' }}>
            <div
              className="flex items-center justify-between px-5 py-4"
              style={{ borderBottom: '1px solid var(--divider)' }}
            >
              <div className="text-[15px] font-semibold tracking-[-0.015em] flex items-center gap-2.5" style={{ color: 'var(--text)' }}>
                <span
                  className="w-8 h-8 rounded-[10px] flex items-center justify-center shrink-0"
                  style={{ background: 'var(--tag-announcement-bg)', color: 'var(--primary)', border: '1px solid var(--glass-border)' }}
                >
                  <CalendarDays size={16} />
                </span>
                <span>Upcoming Events</span>
              </div>
              <Link
                href="/admin/events"
                className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[12px] font-semibold transition-colors"
                style={{
                  background: 'var(--surface-soft)',
                  color: 'var(--primary)',
                  border: '1px solid var(--glass-border)',
                  textDecoration: 'none',
                }}
              >
                Calendar →
              </Link>
            </div>
            {!eventsLoading && upcomingEvents.length === 0 ? (
              <div className="py-8 px-5 text-center text-[13.5px]" style={{ color: 'var(--text-lighter)' }}>
                No upcoming events
              </div>
            ) : (
              <div className="p-2">
                {upcomingEvents.map((e) => (
                  <Link
                    key={e.id}
                    href="/admin/events"
                    className="flex items-center gap-3 px-3.5 py-3 rounded-[14px] transition-colors row-hover-soft"
                    style={{ textDecoration: 'none' }}
                  >
                    <div
                      className="w-10 h-10 rounded-[12px] flex items-center justify-center shrink-0"
                      style={{ background: 'var(--tag-announcement-bg)', color: 'var(--primary)', border: '1px solid var(--glass-border)' }}
                    >
                      <CalendarCheck size={17} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-[13.5px] font-semibold truncate" style={{ color: 'var(--text)' }}>{e.title}</div>
                      <div className="text-[11.5px] mt-0.5 truncate" style={{ color: 'var(--text-light)' }}>
                        {new Date(e.event_date).toLocaleDateString()}
                        {e.location ? ` • ${e.location}` : ''}
                        {registrations?.[e.id] ? ` • ${registrations[e.id].count} registered` : ''}
                      </div>
                    </div>
                    <span
                      className="badge badge-sm rounded-full shrink-0"
                      style={{ background: 'var(--tag-announcement-bg)', color: 'var(--tag-announcement-text)', border: '1px solid var(--tag-announcement-border)' }}
                    >
                      {e.category}
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>

          <div className="liquid-glass-card overflow-hidden flex-1" style={{ borderRadius: 'var(--radius-lg)' }}>
            <div
              className="flex items-center justify-between px-5 py-4"
              style={{ borderBottom: '1px solid var(--divider)' }}
            >
              <div className="text-[15px] font-semibold tracking-[-0.015em] flex items-center gap-2.5" style={{ color: 'var(--text)' }}>
                <span
                  className="w-8 h-8 rounded-[10px] flex items-center justify-center shrink-0"
                  style={{ background: 'var(--tag-announcement-bg)', color: 'var(--primary)', border: '1px solid var(--glass-border)' }}
                >
                  <MessageSquare size={16} />
                </span>
                <span>Messages</span>
              </div>
              <Link
                href="/admin/messages"
                className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[12px] font-semibold transition-colors"
                style={{
                  background: 'var(--surface-soft)',
                  color: 'var(--primary)',
                  border: '1px solid var(--glass-border)',
                  textDecoration: 'none',
                }}
              >
                Open Chat →
              </Link>
            </div>
            {!convLoading ? (
              conversations && conversations.length === 0 ? (
                <div className="py-8 px-5 text-center text-[13.5px]" style={{ color: 'var(--text-lighter)' }}>
                  No messages yet
                </div>
              ) : (
                (conversations ?? []).slice(0, 3).map((conv) => (
                  <MessageItem key={conv.id} initials={conv.other.initials} color="from-primary to-secondary" name={conv.other.name} preview={conv.preview} time={timeLabel(conv.lastMessageAt)} />
                ))
              )
            ) : (
              <div className="py-8 px-5 text-center text-[13.5px]" style={{ color: 'var(--text-lighter)' }}>
                Loading...
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}


export function StudentsSection() {
  const { data, loading, error } = useUniversityData<StudentData[]>(
    useCallback(() => apiFetch<StudentRecord[]>('/api/students').then((records) =>
      records.map((s) => ({
        name: s.studentName,
        initials: initialsOf(s.studentName),
        color: 'from-info to-info/70',
        rollNo: s.rollNo,
        major: s.majorCode,
        majorColor: 'badge-primary',
        email: s.email,
        semester: semesterLabel(s.semesterNo),
      }))
    ), []),
  );
  const students = useMemo(() => data ?? [], [data]);

  const majorStats = useMemo(() => {
    const counts = new Map<string, number>();
    students.forEach((s) => counts.set(s.major, (counts.get(s.major) ?? 0) + 1));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [students]);

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 18 }}>
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', marginBottom: 4 }}>Students</h1>
          <p style={{ fontSize: 14, color: 'var(--text-light)' }}>View and manage all enrolled students</p>
        </div>
        <button style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '8px 16px', fontSize: 13, fontWeight: 600, border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
          <Plus size={14} /> Add Student
        </button>
      </div>
      {students.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4" style={{ marginBottom: 18 }}>
          {majorStats.map(([major, count], i) => (
            <div key={i} className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', padding: 20, border: '1px solid var(--surface-strong)', boxShadow: 'var(--shadow-sm)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                <div style={{ width: 44, height: 44, borderRadius: 'var(--radius-md)', background: 'linear-gradient(135deg, #e8f4fc, #d0e8f5)', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 4px 12px rgba(0,0,0,0.06)' }}>
                  <Users size={20} />
                </div>
              </div>
              <div style={{ fontSize: 28, fontWeight: 800, color: 'var(--accent)', letterSpacing: '-0.5px' }}>{count}</div>
              <div style={{ fontSize: 12, color: 'var(--text-light)', marginTop: 3, fontWeight: 500 }}>{major}</div>
              <div style={{ fontSize: 11, color: 'var(--text-lighter)', marginTop: 4 }}>{Math.round((count / students.length) * 100)}% of total</div>
            </div>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--divider)', padding: '9px 16px', borderRadius: 'var(--radius-md)', border: '1.5px solid var(--secondary)', flex: 1, maxWidth: 400 }}>
          <Search size={14} style={{ color: 'var(--text-lighter)' }} />
          <input type="text" placeholder="Search by name, roll no, or major..." style={{ border: 'none', background: 'none', outline: 'none', fontSize: 13, width: '100%', color: 'var(--text)', fontWeight: 500 }} />
        </div>
        <select style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 140 }}><option>All Semesters</option></select>
        <select style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 140 }}><option>All Years</option></select>
        <select style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 140 }}><option>All Majors</option></select>
        <select style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 140 }}><option>CS</option><option>SE</option><option>IT</option></select>
      </div>
      {loading && !data && <div style={{ fontSize: 13, color: 'var(--text-light)', marginBottom: 12 }}>Loading...</div>}
      {error && !data && <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 12 }}>University server unreachable — retrying…</div>}
      {!loading && !error && students.length === 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', padding: 40, textAlign: 'center', color: 'var(--text-lighter)', fontSize: 14 }}>
          No students yet
        </div>
      )}
      {students.length > 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
          <div style={{ padding: '16px 22px' }}>
            <DataTable
              columns={[
                { key: 'name', label: 'Student', render: (_, row: StudentData) => (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <div style={{ width: 34, height: 34, borderRadius: '50%', background: `linear-gradient(135deg, var(--primary), var(--primary-dark))`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 700, fontSize: 12 }}>{row.initials}</div>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)' }}>{row.name}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-light)' }}>{row.email}</div>
                    </div>
                  </div>
                )},
                { key: 'rollNo', label: 'Roll No' },
                { key: 'major', label: 'Major', render: (v: string) => (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, padding: '3px 10px', borderRadius: 20, fontWeight: 700, letterSpacing: '0.3px', textTransform: 'uppercase', background: v === 'CS' ? 'rgba(30,64,175,0.15)' : v === 'SE' ? 'rgba(107,33,168,0.15)' : 'rgba(30,64,175,0.15)', color: v === 'CS' ? '#1e40af' : v === 'SE' ? '#6b21a8' : '#1e40af' }}>{v}</span>
                )},
                { key: 'semester', label: 'Semester' },
                { key: 'actions', label: '', render: () => (
                  <button style={{ background: 'transparent', color: 'var(--text-light)', border: 'none', cursor: 'pointer', padding: 4, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Eye size={14} /></button>
                )},
              ]}
              data={students}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export function LecturersSection() {
  const { data, loading, error } = useUniversityData<LecturerData[]>(
    useCallback(() => apiFetch<StaffRecord[]>('/api/staff').then((records) =>
      records.map((s) => ({
        name: s.staffName,
        initials: initialsOf(s.staffName),
        color: 'from-primary to-primary-dark/80',
        department: s.unitName,
        courses: 0,
      }))
    ), []),
  );
  const lecturers = useMemo(() => data ?? [], [data]);

  const deptStats = useMemo(() => {
    const counts = new Map<string, number>();
    lecturers.forEach((l) => counts.set(l.department, (counts.get(l.department) ?? 0) + 1));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [lecturers]);

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 18 }}>
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', marginBottom: 4 }}>Lecturers</h1>
          <p style={{ fontSize: 14, color: 'var(--text-light)' }}>Manage faculty and academic staff</p>
        </div>
        <button style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '8px 16px', fontSize: 13, fontWeight: 600, border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
          <Plus size={14} /> Add Lecturer
        </button>
      </div>
      {lecturers.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-[14px]" style={{ marginBottom: 18 }}>
          {deptStats.map(([dept, count], i) => (
            <div key={i} className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', padding: 20, border: '1px solid var(--surface-strong)', boxShadow: 'var(--shadow-sm)' }}>
              <div style={{ fontSize: 28, fontWeight: 800, color: 'var(--accent)', letterSpacing: '-0.5px' }}>{count}</div>
              <div style={{ fontSize: 12, color: 'var(--text-light)', marginTop: 3, fontWeight: 500 }}>{dept}</div>
              <div style={{ fontSize: 11, color: 'var(--text-lighter)', marginTop: 4 }}>{Math.round((count / lecturers.length) * 100)}% of total</div>
            </div>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18, flexWrap: 'wrap' }}>
        <select style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 140, maxWidth: 300, width: '100%' }}><option>All Departments</option></select>
      </div>
      {loading && !data && <div style={{ fontSize: 13, color: 'var(--text-light)', marginBottom: 12 }}>Loading...</div>}
      {error && !data && <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 12 }}>University server unreachable — retrying…</div>}
      {!loading && !error && lecturers.length === 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', padding: 40, textAlign: 'center', color: 'var(--text-lighter)', fontSize: 14 }}>
          No lecturers yet
        </div>
      )}
      {lecturers.length > 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
          <div style={{ padding: '16px 22px' }}>
            <DataTable
              columns={[
                { key: 'name', label: 'Name', render: (_, row: LecturerData) => (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <div style={{ width: 34, height: 34, borderRadius: '50%', background: `linear-gradient(135deg, var(--primary), var(--primary-dark))`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 700, fontSize: 12 }}>{row.initials}</div>
                    <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)' }}>{row.name}</span>
                  </div>
                )},
                { key: 'department', label: 'Department' },
                { key: 'courses', label: 'Courses', render: (v: number) => (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, padding: '3px 10px', borderRadius: 20, fontWeight: 700, letterSpacing: '0.3px', textTransform: 'uppercase', background: 'rgba(30,64,175,0.15)', color: '#1e40af' }}>{v} courses</span>
                )},
                { key: 'actions', label: 'Actions', render: () => (
                  <button style={{ background: 'transparent', color: 'var(--text-light)', border: 'none', cursor: 'pointer', padding: '6px 14px', fontSize: 12, fontWeight: 600, borderRadius: 'var(--radius-sm)' }}>View</button>
                )},
              ]}
              data={lecturers}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export function StaffSection() {
  const [staffTab, setStaffTab] = useState('Staff Overview');
  const staffTabs = ['Staff Overview', 'Departments'];

  const { data, loading, error } = useUniversityData<StaffData[]>(
    useCallback(() => apiFetch<StaffRecord[]>('/api/staff').then((records) =>
      records.map((s) => ({
        name: s.staffName,
        initials: initialsOf(s.staffName),
        color: 'from-info to-info/70',
        staffId: s.staffNo,
        department: s.unitName,
        role: '',
        roleColor: 'badge-primary',
        phone: s.phoneNo ?? '',
        email: '',
      }))
    ), []),
  );
  const staff = useMemo(() => data ?? [], [data]);

  const deptCount = useMemo(() => new Set(staff.map((s) => s.department)).size, [staff]);

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 18 }}>
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', marginBottom: 4 }}>Staff</h1>
          <p style={{ fontSize: 14, color: 'var(--text-light)' }}>University administrative and support staff</p>
        </div>
        <button style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '8px 16px', fontSize: 13, fontWeight: 600, border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
          <Plus size={14} /> Add Staff
        </button>
      </div>
      <div style={{ display: 'flex', gap: 4, marginBottom: 18, borderBottom: '1px solid var(--surface)' }}>
        {staffTabs.map((t) => (
          <button key={t} onClick={() => setStaffTab(t)} style={{ padding: '12px 16px', fontSize: 13, fontWeight: 600, color: staffTab === t ? 'var(--primary)' : 'var(--text-light)', cursor: 'pointer', borderBottom: staffTab === t ? '2.5px solid var(--primary)' : '2.5px solid transparent', background: 'none', borderTop: 'none', borderLeft: 'none', borderRight: 'none' }}>
            {t}
          </button>
        ))}
      </div>
      {staff.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-[14px]" style={{ marginBottom: 18 }}>
          {[
            { value: staff.length, label: 'Total Staff' },
            { value: deptCount, label: 'Departments' },
            { value: staff.length, label: 'Staff IDs' },
          ].map((s, i) => (
            <div key={i} className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', padding: 20, border: '1px solid var(--surface-strong)', boxShadow: 'var(--shadow-sm)' }}>
              <div style={{ fontSize: 28, fontWeight: 800, color: 'var(--accent)', letterSpacing: '-0.5px' }}>{s.value}</div>
              <div style={{ fontSize: 12, color: 'var(--text-light)', marginTop: 3, fontWeight: 500 }}>{s.label}</div>
            </div>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--divider)', padding: '9px 16px', borderRadius: 'var(--radius-md)', border: '1.5px solid var(--secondary)', flex: 1, maxWidth: 300 }}>
          <Search size={14} style={{ color: 'var(--text-lighter)' }} />
          <input type="text" placeholder="Search staff..." style={{ border: 'none', background: 'none', outline: 'none', fontSize: 13, width: '100%', color: 'var(--text)', fontWeight: 500 }} />
        </div>
        <select style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 140 }}><option>All Departments</option><option>Administration</option><option>IT Support</option><option>Library</option><option>HR</option></select>
      </div>
      {loading && !data && <div style={{ fontSize: 13, color: 'var(--text-light)', marginBottom: 12 }}>Loading...</div>}
      {error && !data && <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 12 }}>University server unreachable — retrying…</div>}
      {!loading && !error && staff.length === 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', padding: 40, textAlign: 'center', color: 'var(--text-lighter)', fontSize: 14 }}>
          No staff yet
        </div>
      )}
      {staff.length > 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
          <div style={{ padding: '16px 22px' }}>
            <DataTable
              columns={[
                { key: 'name', label: 'Staff', render: (_, row: StaffData) => (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <div style={{ width: 34, height: 34, borderRadius: '50%', background: `linear-gradient(135deg, var(--primary), var(--primary-dark))`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 700, fontSize: 12 }}>{row.initials}</div>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)' }}>{row.name}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-light)' }}>{row.email}</div>
                    </div>
                  </div>
                )},
                { key: 'staffId', label: 'Staff ID' },
                { key: 'department', label: 'Department' },
                { key: 'role', label: 'Role', render: (v: string, row: StaffData) => (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, padding: '3px 10px', borderRadius: 20, fontWeight: 700, letterSpacing: '0.3px', textTransform: 'uppercase', background: row.role === 'Office Manager' || row.role === 'Receptionist' ? 'rgba(30,64,175,0.15)' : row.role === 'Accountant' ? 'rgba(34,197,94,0.15)' : row.role === 'Technician' ? 'rgba(0,105,92,0.15)' : row.role === 'Librarian' ? 'rgba(107,33,168,0.15)' : 'rgba(146,64,14,0.15)', color: row.role === 'Office Manager' || row.role === 'Receptionist' ? '#1e40af' : row.role === 'Accountant' ? '#166534' : row.role === 'Technician' ? '#00695c' : row.role === 'Librarian' ? '#6b21a8' : '#92400e' }}>{v}</span>
                )},
                { key: 'phone', label: 'Phone' },
                { key: 'actions', label: '', render: () => (
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button style={{ background: 'transparent', color: 'var(--text-light)', border: 'none', cursor: 'pointer', padding: 4, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Eye size={14} /></button>
                    <button style={{ background: 'transparent', color: 'var(--text-light)', border: 'none', cursor: 'pointer', padding: 4, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><MessageSquare size={14} /></button>
                  </div>
                )},
              ]}
              data={staff}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export { default as ExamResultsSection } from '@/components/shared/ExamResultDistributionSection';

function CohortCourseInfo({ items }: { items: ScheduleRecord[] }) {
  const rows = useMemo(() => {
    const byCode = new Map<string, { code: string; name: string; staff: Set<string> }>();
    for (const s of items) {
      // LMS / Assignment reservations have no course; they belong on the grid
      // but never in the course list.
      if (s.scheduleType !== 'COURSE' || !s.courseCode) continue;
      const staff = (s.staffNames && s.staffNames.length > 0 ? s.staffNames : s.staffName ? [s.staffName] : []).join(', ');
      const cur = byCode.get(s.courseCode) ?? { code: s.courseCode, name: s.courseName ?? s.courseCode, staff: new Set<string>() };
      if (staff) cur.staff.add(staff);
      byCode.set(s.courseCode, cur);
    }
    return [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));
  }, [items]);
  if (rows.length === 0) return null;
  return (
    <div style={{ borderTop: '1px solid var(--surface)', padding: '10px 18px 14px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--accent)' }}>
          Course Information
        </span>
        <span style={{ fontSize: 10.5, color: 'var(--text-lighter)', fontWeight: 600 }}>
          ({rows.length} {rows.length === 1 ? 'course' : 'courses'})
        </span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 220, overflowY: 'auto' }}>
        {rows.map((r) => (
          <div key={r.code} style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <span style={{ fontSize: 11.5, fontWeight: 800, color: 'var(--accent)', fontFamily: 'Consolas, Menlo, monospace', flexShrink: 0 }}>{r.code}</span>
            <span title={r.name} style={{ fontSize: 11.5, color: 'var(--text)', fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {r.name}
            </span>
            <span title={Array.from(r.staff).join(', ')} style={{ fontSize: 11, color: 'var(--text-light)', flexShrink: 0, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {Array.from(r.staff).join(', ') || '\u2014'}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

const FILLER_META: Record<'LMS' | 'ASSIGNMENT', { label: string; fg: string; bg: string; border: string }> = {
  LMS: {
    label: 'LMS',
    fg: '#7c3aed',
    bg: 'linear-gradient(135deg, rgba(139,92,246,0.14), rgba(139,92,246,0.05))',
    border: '1.5px solid rgba(139,92,246,0.35)',
  },
  ASSIGNMENT: {
    label: 'Assignment',
    fg: '#d97706',
    bg: 'linear-gradient(135deg, rgba(251,191,36,0.14), rgba(251,191,36,0.05))',
    border: '1.5px solid rgba(251,191,36,0.35)',
  },
};

/**
 * A solver reservation that occupies a free cell. LMS / Assignment rows carry
 * no course, room or staff, so they must never be rendered as a course card or
 * included in the Course Information list.
 */
function FillerCard({ schedule }: { schedule: ScheduleRecord }) {
  const meta = FILLER_META[schedule.scheduleType === 'ASSIGNMENT' ? 'ASSIGNMENT' : 'LMS'];
  const sectionLabel = schedule.sections?.length ? ` · Section ${schedule.sections.join('+')}` : '';
  return (
    <div
      title={`${meta.label} reservation${sectionLabel}`}
      style={{
        flex: '1 1 0%',
        minWidth: 0,
        minHeight: 112,
        background: meta.bg,
        border: meta.border,
        borderRadius: 'var(--radius-md)',
        padding: '6px 8px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
        overflow: 'hidden',
        boxSizing: 'border-box',
      }}
    >
      <span
        style={{
          fontSize: 11,
          fontWeight: 800,
          color: meta.fg,
          textTransform: 'uppercase',
          letterSpacing: '0.4px',
          textAlign: 'center',
        }}
      >
        {meta.label}
      </span>
      <span
        style={{
          fontSize: 9,
          fontWeight: 600,
          color: 'var(--text-lighter)',
          textTransform: 'uppercase',
          letterSpacing: '0.3px',
          textAlign: 'center',
        }}
      >
        Reserved
      </span>
    </div>
  );
}

const termYearLabel = (t: AcademicTermRecord): string => `AY ${academicYearLabel(t.academicYear)}`;

export function TimetableSection() {
  const terms = useUniversityData<AcademicTermRecord[]>(
    useCallback(() => apiFetch<AcademicTermRecord[]>('/api/terms'), [])
  );
  const termOptions = useMemo(() => filterDisplayTerms(terms.data), [terms.data]);
  // Default to the term that actually has a published timetable (the latest
  // published generation), exactly like the lab timetable view. Falling back
  // to a term merely marked PUBLISHED/ACTIVE used to select the wrong term and
  // show "No schedules published yet" even though a published timetable
  // existed for another term.
  const [selectedTermId, setSelectedTermId] = useState<string>('');
  const [publishedTermIds, setPublishedTermIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (selectedTermId || termOptions.length === 0) return undefined;
    let alive = true;
    (async () => {
      try {
        const lists = await Promise.all(
          termOptions.map((t) => getGenerations(t.termId).catch(() => [] as GenerationSessionResponse[])),
        );
        if (!alive) return;
        const withPublished = termOptions
          .map((t, i) => ({ t, published: (lists[i] ?? []).find((g) => g.status === 'PUBLISHED') }))
          .filter((x): x is { t: AcademicTermRecord; published: GenerationSessionResponse } => Boolean(x.published));
        setPublishedTermIds(new Set(withPublished.map((x) => x.t.termId)));
        if (withPublished.length > 0) {
          withPublished.sort((a, b) => String(b.published.publishedAt ?? '').localeCompare(String(a.published.publishedAt ?? '')));
          setSelectedTermId(withPublished[0].t.termId);
        } else {
          setSelectedTermId(termOptions[0].termId);
        }
      } catch {
        if (alive) setSelectedTermId(termOptions[0].termId);
      }
    })();
    return () => {
      alive = false;
    };
  }, [selectedTermId, termOptions]);
  const activeTerm = termOptions.find((t) => t.termId === selectedTermId) ?? null;
  const termId = activeTerm?.termId ?? '';

  // The generation list tells us whether this term has an unpublished
  // COMPLETED generation (the only state that may be published).
  const generationList = useUniversityData<GenerationSessionResponse[]>(
    useCallback(() => (termId ? getGenerations(termId) : Promise.resolve([])), [termId]),
  );
  const generations = generationList.data;
  const refreshGenerations = generationList.refresh;
  useEffect(() => {
    if (termId) void refreshGenerations();
  }, [termId, refreshGenerations]);
  const completedGeneration = useMemo(
    () => (generations ?? []).find((g) => g.status === 'COMPLETED') ?? null,
    [generations],
  );

  // The admin timetable is the published timetable only. Draft/generation
  // previews live in the generation review screens.
  const schedules = useUniversityData<ScheduleRecord[]>(
    useCallback(
      () => (termId ? apiFetch<ScheduleRecord[]>(`/api/schedules/published?termId=${termId}`) : Promise.resolve([])),
      [termId],
    )
  );
  const refreshSchedules = schedules.refresh;
  useEffect(() => {
    if (termId) void refreshSchedules();
  }, [termId, refreshSchedules]);

  const [timeGrid, setTimeGrid] = useState<{ periodLabels: string[]; lunchLabel: string }>({
    periodLabels: [...PERSISTED_PERIOD_LABELS],
    lunchLabel: PERSISTED_LUNCH_LABEL,
  });
  useEffect(() => {
    let on = true;
    getTimetableTimeGrid().then((g) => {
      if (on) setTimeGrid(g);
    });
    return () => {
      on = false;
    };
  }, []);

  const [viewSemester, setViewSemester] = useState<number | 'all'>('all');
  const [viewSection, setViewSection] = useState<string>('all');

  // Real course sessions plus the solver's LMS / Assignment reservations that
  // occupy otherwise free cells. BREAK rows are intentionally omitted.
  const all = useMemo(
    () => (schedules.data ?? []).filter(
      (s) => s.scheduleType === 'COURSE' || s.scheduleType === 'LMS' || s.scheduleType === 'ASSIGNMENT'
    ),
    [schedules.data]
  );
  const semesterOptions = useMemo(
    () => [...new Set(all.map((s) => s.semesterNo ?? 0).filter((n) => n > 0))].sort((a, b) => a - b),
    [all]
  );
  const sectionOptions = useMemo(
    () => [...new Set(all.flatMap(sectionsOfSchedule))].sort(),
    [all]
  );

  const groups = useMemo(() => {
    const filtered = all.filter(
      (s) =>
        (viewSemester === 'all' || (s.semesterNo ?? 0) === viewSemester) &&
        (viewSection === 'all' || sectionsOfSchedule(s).includes(viewSection))
    );
    const grouped = groupSchedulesByCohort(filtered);
    // A combined-section row (e.g. "A+B") is filtered in for every section it
    // serves. Without this, choosing Section A would still render the Section B
    // and Section C grids — each containing only the shared courses. When the
    // user picks a section, only that section's grid belongs on screen.
    return viewSection === 'all' ? grouped : grouped.filter((g) => g.section === viewSection);
  }, [all, viewSemester, viewSection]);

  const dayByGroup = useMemo(
    () => groups.map((group) => ({ group })),
    [groups]
  );

  // -------------------------------------------------------------------------
  // Excel export
  //
  // The toolbar button only OPENS the preview. Nothing is written to disk
  // until the admin presses "Export Excel" inside the preview modal; pressing
  // "Cancel" closes it without exporting.
  // -------------------------------------------------------------------------
  const [exporting, setExporting] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const exportScopeLabel = useMemo(() => {
    const parts: string[] = [];
    if (viewSemester !== 'all') parts.push(`Semester ${viewSemester}`);
    if (viewSection !== 'all') parts.push(`Section ${viewSection}`);
    return parts.length > 0 ? parts.join(' · ') : 'All semesters · All sections';
  }, [viewSemester, viewSection]);

  const exportContext = useMemo(
    () => ({
      termId: termId || 'timetable',
      termLabel: activeTerm
        ? `${termYearLabel(activeTerm)} — ${
            activeTerm.examTypeId
              ? activeTerm.examTypeId.includes('final')
                ? 'Final Exam'
                : 'Midterm Exam'
              : 'Base Term'
          }`
        : 'Published timetable',
      academicYear: activeTerm?.academicYear != null ? academicYearLabel(activeTerm.academicYear) : '',
      scopeLabel: exportScopeLabel,
      exportedAt: new Date().toISOString(),
      periodLabels: timeGrid.periodLabels,
      lunchLabel: timeGrid.lunchLabel,
    }),
    [termId, activeTerm, exportScopeLabel, timeGrid]
  );

  // The preview model is pure (no spreadsheet library), so it can be built
  // as soon as the modal opens.
  const exportModel = useMemo(
    () => (previewOpen ? buildTimetableExportModel(exportContext, groups) : null),
    [previewOpen, exportContext, groups]
  );

  const openExportPreview = useCallback(() => {
    if (groups.length === 0) {
      toast.error('Nothing to export — the published timetable is empty for this view.');
      return;
    }
    setPreviewOpen(true);
  }, [groups.length]);

  const closeExportPreview = useCallback(() => {
    if (exporting) return;
    setPreviewOpen(false);
  }, [exporting]);

  const handleExport = useCallback(async () => {
    if (exporting) return;
    if (!exportModel) {
      toast.error('Nothing to export — the published timetable is empty for this view.');
      return;
    }
    setExporting(true);
    try {
      // Lazy-load the spreadsheet library: it is ~1 MB and is only needed when
      // the user actually asks for a workbook.
      const XLSX = await loadSpreadsheet();

      // `groups` is exactly what the screen shows, so the workbook mirrors it.
      const workbook = buildTimetableWorkbook(XLSX, exportModel);
      const fileName = timetableExportFileName(exportContext);
      downloadWorkbook(XLSX, workbook, fileName);
      setPreviewOpen(false);
      toast.success(
        `Exported ${exportModel.cohorts.length} schedule table${exportModel.cohorts.length === 1 ? '' : 's'} · ${fileName}`
      );
    } catch (err) {
      console.error('[timetable] Excel export failed', err);
      toast.error('Excel export failed — please try again.');
    } finally {
      setExporting(false);
    }
  }, [exporting, exportModel, exportContext]);

  return (
    <div>
      <h1 style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', marginBottom: 4 }}>Timetable</h1>
      <p style={{ fontSize: 14, color: 'var(--text-light)', marginBottom: 20 }}>Weekly class schedule</p>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18, flexWrap: 'wrap' }}>
        <select
          value={selectedTermId}
          onChange={(e) => {
            setSelectedTermId(e.target.value);
            // Semester/section options are term-specific. Keeping a stale
            // value would silently filter the new term down to zero groups.
            setViewSemester('all');
            setViewSection('all');
          }}
          style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 180, cursor: 'pointer' }}
        >
          {termOptions.map((t) => (
            <option key={t.termId} value={t.termId}>
              {termYearLabel(t)} — {t.examTypeId ? (t.examTypeId.includes('final') ? 'Final Exam' : 'Midterm Exam') : 'Base Term'} ({publishedTermIds.has(t.termId) ? 'published' : t.status.toLowerCase()})
            </option>
          ))}
        </select>
        <select
          value={viewSemester === 'all' ? 'all' : String(viewSemester)}
          onChange={(e) => setViewSemester(e.target.value === 'all' ? 'all' : Number(e.target.value))}
          style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 140, cursor: 'pointer' }}
        >
          <option value="all">All semesters (overview)</option>
          {semesterOptions.map((n) => (
            <option key={n} value={n}>Semester {n}</option>
          ))}
        </select>
        <select
          value={viewSection}
          onChange={(e) => setViewSection(e.target.value)}
          style={{ padding: '9px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 14, color: 'var(--text)', fontWeight: 500, minWidth: 140, cursor: 'pointer' }}
        >
          <option value="all">All sections</option>
          {sectionOptions.map((n) => (
            <option key={n} value={n}>Section {n}</option>
          ))}
        </select>
        {completedGeneration && (
          <button
            style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '8px 16px', fontSize: 13, fontWeight: 600, border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}
            title={`Publish completed generation ${completedGeneration.generationId}`}
          >
            <FlaskConical size={14} /> Publish
          </button>
        )}
        <button
          type="button"
          onClick={openExportPreview}
          disabled={groups.length === 0}
          title={
            groups.length === 0
              ? 'No published timetable in the current view'
              : `Preview the Excel export (${exportScopeLabel})`
          }
          style={{
            background: 'linear-gradient(var(--primary), var(--primary-dark))',
            color: '#fff',
            borderRadius: 'var(--radius-sm)',
            padding: '8px 16px',
            fontSize: 13,
            fontWeight: 600,
            border: 'none',
            cursor: groups.length === 0 ? 'not-allowed' : 'pointer',
            opacity: groups.length === 0 ? 0.6 : 1,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <Download size={14} /> Export
        </button>
      </div>
      {(terms.loading || schedules.loading) && !terms.data && <div style={{ fontSize: 13, color: 'var(--text-light)', marginBottom: 12 }}>Loading...</div>}
      {terms.data && !selectedTermId && <div style={{ fontSize: 13, color: 'var(--text-light)', marginBottom: 12 }}>Loading published timetable…</div>}
      {(terms.error || schedules.error) && !terms.data && <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 12 }}>University server unreachable — retrying…</div>}
      {selectedTermId && !terms.loading && !terms.error && terms.data && !schedules.loading && !schedules.error && groups.length === 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', padding: 40, textAlign: 'center', color: 'var(--text-lighter)', fontSize: 14 }}>
          No schedules published yet
        </div>
      )}
      {dayByGroup.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
          {dayByGroup.map(({ group }) => {
            const courseCount = group.items.filter((s) => s.scheduleType === 'COURSE').length;
            const fillerCount = group.items.length - courseCount;
            return (
            <div key={`${group.semesterNo}|${group.section}`} className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, padding: '12px 18px', borderBottom: '1px solid var(--surface)' }}>
                <span style={{ fontSize: 14, fontWeight: 800, color: 'var(--accent)' }}>
                  Semester {group.semesterNo} — Section {group.section}
                </span>
                <span style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-lighter)' }}>
                  {courseCount} {courseCount === 1 ? 'session' : 'sessions'}
                </span>
                {fillerCount > 0 && (
                  <span style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-lighter)' }}>
                    · {fillerCount} LMS/Assignment
                  </span>
                )}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: `96px repeat(${TIMETABLE_GRID_COLUMNS - 1}, minmax(122px, 1fr))`, gap: 1, background: 'var(--secondary)', borderTop: '1px solid var(--secondary)' }}>
                <div style={{ gridColumn: 1, gridRow: 1, background: 'var(--secondary-lighter)', padding: '9px 10px', fontSize: 10, fontWeight: 700, color: 'var(--text-light)', letterSpacing: '0.5px', textTransform: 'uppercase', display: 'flex', alignItems: 'center' }}>Day</div>
                {TIMETABLE_PERIOD_HEADERS.map((h, ci) => {
                  const isLunch = h === 'LUNCH';
                  return (
                    <div
                      key={h}
                      style={{
                        gridColumn: ci + 2,
                        gridRow: 1,
                        background: isLunch ? 'rgba(251,191,36,0.12)' : 'var(--secondary-lighter)',
                        padding: '9px 10px',
                        fontSize: 11,
                        fontWeight: 800,
                        color: isLunch ? '#d97706' : 'var(--primary)',
                        textAlign: 'center',
                        borderRadius: 6,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 2,
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <span>{h}</span>
                      {!isLunch && (
                        <span style={{ fontSize: 9.5, fontWeight: 500, color: 'var(--text-lighter)' }}>
                          {timeGrid.periodLabels[ci < 3 ? ci : ci - 1] ?? ''}
                        </span>
                      )}
                    </div>
                  );
                })}
                {buildGridDays(group.items).map((gridDay) => {
                  const day = gridDay.day;
                  return (
                    <React.Fragment key={`day-${day}`}>
                      <div key={`day-header-${day}`} style={{ gridColumn: 1, gridRow: day + 1, position: 'sticky', left: 0, background: 'var(--secondary-lighter)', padding: '10px 12px', fontSize: 12.5, fontWeight: 800, color: 'var(--accent)', borderRadius: 6, borderStyle: 'solid', borderWidth: '1.5px', borderColor: 'var(--surface-border)', display: 'flex', flexDirection: 'column', justifyContent: 'center', boxShadow: '1px 0 0 var(--surface-border)' }}>
                        {gridDay.name}
                      </div>
                      {/* LUNCH is a structural divider at grid column 5: no
                          period may ever be rendered in this column. */}
                      <div
                        key={`lunch-${day}`}
                        style={{
                          gridColumn: TIMETABLE_LUNCH_COLUMN + 1,
                          gridRow: day + 1,
                          background: 'repeating-linear-gradient(45deg, var(--divider), var(--divider) 6px, var(--secondary-lighter) 6px, var(--secondary-lighter) 12px)',
                          minHeight: 112,
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-lighter)', fontStyle: 'italic', textTransform: 'uppercase', letterSpacing: '0.5px', whiteSpace: 'pre-line', textAlign: 'center' }}>
                          LUNCH<br />{timeGrid.lunchLabel}
                        </span>
                      </div>
                      {gridDay.segments.map((seg) => {
                        // Grid columns: 1 = day label, 2..4 = P1..P3,
                        // 5 = LUNCH, 6..8 = P4..P6.
                        const colStart = periodGridColumn(seg.from) + 1;
                        const span = seg.to - seg.from + 1;
                        const isLab = seg.isLab;
                        const roomCaption = seg.roomCaption;
                        const roomMissing = seg.roomMissing;
                        const cardBg = isLab
                          ? 'linear-gradient(135deg, rgba(16,185,129,0.12), rgba(16,185,129,0.05))'
                          : 'linear-gradient(135deg, rgba(40,114,161,0.14), rgba(40,114,161,0.05))';
                        const cardBorder = isLab
                          ? '1.5px solid rgba(16,185,129,0.35)'
                          : '1.5px solid rgba(40,114,161,0.35)';
                        const fgColor = isLab ? '#059669' : 'var(--primary)';
                        const labelText = seg.label;
                        return (
                          <div
                            key={`${day}-${seg.from}-${seg.to}`}
                            style={{
                              gridColumn: `${colStart} / span ${span}`,
                              gridRow: `${day + 1} / span 1`,
                              background: cardBg,
                              border: cardBorder,
                              borderRadius: 'var(--radius-md)',
                              margin: 2,
                              padding: '6px 10px',
                              minHeight: 112,
                              minWidth: 0,
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 4,
                              overflow: 'hidden',
                              boxSizing: 'border-box',
                            }}
                          >
                            <span
                              style={{
                                fontSize: 13.5,
                                fontWeight: 800,
                                color: fgColor,
                                letterSpacing: '0.2px',
                                maxWidth: '100%',
                                lineHeight: 1.25,
                                wordBreak: 'break-word',
                                textAlign: 'center',
                              }}
                            >
                              {seg.courseCodes.join(' / ')}
                            </span>
                            <span
                              className="badge badge-xs"
                              style={{
                                background: isLab ? 'rgba(16,185,129,0.15)' : 'rgba(40,114,161,0.15)',
                                color: fgColor,
                                border: 'none',
                                fontWeight: 700,
                                lineHeight: 1,
                                padding: '1px 5px',
                                fontSize: 9.5,
                                letterSpacing: '0.3px',
                                textTransform: 'uppercase',
                              }}
                            >
                              {labelText}
                            </span>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 3,
                                fontSize: 9.5,
                                fontWeight: 700,
                                color: roomMissing ? 'var(--warning)' : 'var(--text-light)',
                                lineHeight: 1.25,
                                maxWidth: '100%',
                                textAlign: 'center',
                              }}
                            >
                              <DoorOpen size={10} style={{ flexShrink: 0 }} />
                              {roomCaption}
                            </span>
                            {seg.sectionsLabel && (
                              <span
                                style={{
                                  fontSize: 9,
                                  fontWeight: 600,
                                  color: 'var(--text-lighter)',
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.3px',
                                  marginTop: 2,
                                }}
                              >
                                {seg.sectionsLabel}
                              </span>
                            )}
                          </div>
                        );
                      })}
                      {[1, 2, 3, 4, 5, 6].filter((period) => !gridDay.covered.has(period)).map((period) => {
                        const col = periodGridColumn(period) + 1;
                        const fillers = gridDay.fillersByPeriod.get(period) ?? [];
                        if (fillers.length > 0) {
                          return (
                            <div
                              key={`filler-${period}`}
                              style={{
                                gridColumn: col,
                                gridRow: day + 1,
                                display: 'flex',
                                gap: 4,
                                padding: 2,
                                minHeight: 112,
                                minWidth: 0,
                                boxSizing: 'border-box',
                              }}
                            >
                              {fillers.map((f) => (
                                <FillerCard key={f.scheduleId} schedule={f} />
                              ))}
                            </div>
                          );
                        }
                        return (
                          <div key={`empty-${period}`} style={{ gridColumn: col, gridRow: day + 1, background: 'var(--surface-soft)', padding: '6px 10px', minHeight: 112 }} />
                        );
                      })}
                    </React.Fragment>
                  );
                })}
              </div>
              <CohortCourseInfo items={group.items} />
            </div>
            );
          })}
        </div>
      )}
      {previewOpen && exportModel && (
        <TimetableExportPreview
          model={exportModel}
          fileName={timetableExportFileName(exportContext)}
          exporting={exporting}
          onCancel={closeExportPreview}
          onConfirm={() => void handleExport()}
        />
      )}
    </div>
  );
}

export { default as EventsSection } from '@/components/shared/EventsSection';
export { default as FinanceSection } from '@/components/shared/FinanceSection';


interface SavedSettings {
  notifications: { push: boolean; emailDigest: boolean; messageAlerts: boolean; eventReminders: boolean };
  profile: { phone: string; bio: string };
}

export function SettingsSection() {
  const [settingsTab, setSettingsTab] = useState('Profile');
  const settingsTabs = ['Profile', 'Notifications', 'Security', 'Appearance', 'Blocked'];
  const [notifPrefs, setNotifPrefs] = useState({ push: true, emailDigest: false, messageAlerts: true, eventReminders: true });
  const [profilePhone, setProfilePhone] = useState('');
  const [profileBio, setProfileBio] = useState('');
  const [savedProfile, setSavedProfile] = useState({ phone: '', bio: '' });
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingNotifs, setSavingNotifs] = useState(false);
  const { user: session } = useSession();
  const { profile, loading } = useMyProfile();
  const me = session?.email ?? '';
  const name = profile?.name || session?.name || 'User';

  const loadSettings = useCallback(async () => {
    setSettingsLoading(true);
    try {
      const saved = await apiFetch<SavedSettings>('/api/settings');
      setNotifPrefs(saved.notifications);
      setSavedProfile(saved.profile);
      setProfilePhone(saved.profile.phone);
      setProfileBio(saved.profile.bio);
    } catch {
      toast.error('Could not load your saved settings');
    } finally {
      setSettingsLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load saved settings on mount
    void loadSettings();
  }, [loadSettings]);

  const saveProfile = async () => {
    if (savingProfile) return;
    setSavingProfile(true);
    try {
      const saved = await apiFetch<SavedSettings>('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: { phone: profilePhone, bio: profileBio } }),
      });
      setSavedProfile(saved.profile);
      setProfilePhone(saved.profile.phone);
      setProfileBio(saved.profile.bio);
      toast.success('Profile settings saved');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save your profile settings');
    } finally {
      setSavingProfile(false);
    }
  };

  const saveNotifs = async () => {
    if (savingNotifs) return;
    setSavingNotifs(true);
    try {
      const saved = await apiFetch<SavedSettings>('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notifications: notifPrefs }),
      });
      setNotifPrefs(saved.notifications);
      toast.success('Notification preferences saved');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save notification preferences');
    } finally {
      setSavingNotifs(false);
    }
  };

  const notifToggles = [
    { key: 'push', label: 'Push Notifications', desc: 'Receive push notifications on your device' },
    { key: 'emailDigest', label: 'Email Digest', desc: 'Receive daily email digest of updates' },
    { key: 'messageAlerts', label: 'Message Alerts', desc: 'Get notified when you receive new messages' },
    { key: 'eventReminders', label: 'Event Reminders', desc: 'Get reminders about upcoming events' },
  ] as const;

  return (
    <div>
      <h1 style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', marginBottom: 4 }}>Settings</h1>
      <p style={{ fontSize: 14, color: 'var(--text-light)', marginBottom: 20 }}>Manage system preferences and configurations</p>
      <div className="grid grid-cols-1 lg:grid-cols-[1.6fr_1fr] gap-[18px]">
        <div>
          {settingsTab === 'Profile' && (
            <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 22px', borderBottom: '1px solid var(--surface)' }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 8 }}><User size={16} /> Profile Information</div>
              </div>
              <div style={{ padding: '16px 22px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 20 }}>
                  <div style={{ width: 72, height: 72, borderRadius: '50%', background: 'linear-gradient(135deg, #cbdde9, #cbdde9)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 28, fontWeight: 800, color: 'var(--primary)' }}>{initialsOf(name)}</div>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--accent)' }}>{loading ? 'Loading...' : name}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-light)' }}>{loading ? '' : profile?.unit ? `System Administrator • ${profile.unit}` : me}</div>
                  </div>
                </div>
                {loading ? (
                  <div className="text-center py-8 text-sm" style={{ color: 'var(--text-lighter)' }}>Loading profile...</div>
                ) : (
                <>
                <div style={{ marginBottom: 16 }}>
                  <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Full Name</label>
                  <input type="text" value={name} readOnly style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 13, color: 'var(--text-light)', cursor: 'not-allowed' }} />
                  <div style={{ fontSize: 11, color: 'var(--text-lighter)', marginTop: 4 }}>Managed by the academic office.</div>
                </div>
                <div style={{ marginBottom: 16 }}>
                  <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Email</label>
                  <input type="email" value={me} readOnly style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--surface)', fontSize: 13, color: 'var(--text-light)', cursor: 'not-allowed' }} />
                </div>
                <div style={{ marginBottom: 16 }}>
                  <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Phone Number</label>
                  <input type="tel" value={profilePhone} onChange={(e) => setProfilePhone(e.target.value)} placeholder={profile?.phone || 'Enter a phone number'} style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }} />
                </div>
                <div style={{ marginBottom: 16 }}>
                  <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Bio</label>
                  <textarea value={profileBio} onChange={(e) => setProfileBio(e.target.value)} placeholder="Tell us about yourself..." maxLength={500} style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)', fontFamily: 'inherit', resize: 'vertical', minHeight: 80 }} />
                </div>
                <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', alignItems: 'center' }}>
                  {settingsLoading && <span style={{ fontSize: 11, color: 'var(--text-lighter)', marginRight: 'auto' }}>Loading saved settings...</span>}
                  <button
                    onClick={() => { setProfilePhone(savedProfile.phone); setProfileBio(savedProfile.bio); }}
                    disabled={savingProfile}
                    style={{ background: 'transparent', color: 'var(--text-light)', borderRadius: 'var(--radius-sm)', padding: '10px 20px', fontSize: 13, fontWeight: 600, cursor: 'pointer', border: 'none' }}
                  >Cancel</button>
                  <button
                    onClick={() => void saveProfile()}
                    disabled={savingProfile || settingsLoading}
                    style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '10px 20px', fontSize: 13, fontWeight: 600, border: 'none', cursor: 'pointer', opacity: savingProfile || settingsLoading ? 0.6 : 1 }}
                  >{savingProfile ? 'Saving...' : 'Save Changes'}</button>
                </div>
                </>
                )}
              </div>
            </div>
          )}
          {settingsTab === 'Notifications' && (
            <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 22px', borderBottom: '1px solid var(--surface)' }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 8 }}><Bell size={16} /> Notification Preferences</div>
              </div>
              <div style={{ padding: '16px 22px' }}>
                {notifToggles.map(({ key, label, desc }) => (
                  <div key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 0', borderBottom: '1px solid var(--divider)' }}>
                    <div>
                      <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--accent)' }}>{label}</div>
                      <div style={{ fontSize: 12, color: 'var(--text-lighter)', marginTop: 2 }}>{desc}</div>
                    </div>
                    <button onClick={() => setNotifPrefs(prev => ({ ...prev, [key]: !prev[key] }))}
                      style={{ width: 44, height: 24, borderRadius: 12, border: 'none', cursor: 'pointer', position: 'relative', transition: 'all 0.2s', background: notifPrefs[key] ? 'var(--primary)' : 'var(--surface-hover)' }}>
                      <div style={{ width: 18, height: 18, borderRadius: '50%', background: '#fff', position: 'absolute', top: 3, transition: 'all 0.2s', left: notifPrefs[key] ? 24 : 3, boxShadow: '0 1px 3px rgba(0,0,0,0.2)' }} />
                    </button>
                  </div>
                ))}
                <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 10, paddingTop: 14 }}>
                  {settingsLoading && <span style={{ fontSize: 11, color: 'var(--text-lighter)', marginRight: 'auto' }}>Loading saved settings...</span>}
                  <button
                    onClick={() => void saveNotifs()}
                    disabled={savingNotifs || settingsLoading}
                    style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '10px 20px', fontSize: 13, fontWeight: 600, border: 'none', cursor: 'pointer', opacity: savingNotifs || settingsLoading ? 0.6 : 1 }}
                  >{savingNotifs ? 'Saving...' : 'Save Preferences'}</button>
                </div>
              </div>
            </div>
          )}
          {settingsTab === 'Security' && (
            <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 22px', borderBottom: '1px solid var(--surface)' }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 8 }}><Shield size={16} /> Security</div>
              </div>
              <div style={{ padding: '16px 22px' }}>
                <div style={{ marginBottom: 16 }}><label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Current Password</label><input type="password" placeholder="Enter current password" style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }} /></div>
                <div style={{ marginBottom: 16 }}><label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>New Password</label><input type="password" placeholder="Enter new password" style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }} /></div>
                <div style={{ marginBottom: 16 }}><label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>Confirm New Password</label><input type="password" placeholder="Confirm new password" style={{ width: '100%', padding: '10px 14px', borderRadius: 'var(--radius-sm)', border: '1.5px solid var(--secondary)', background: 'var(--secondary-lighter)', fontSize: 13, color: 'var(--text)' }} /></div>
                <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                  <button style={{ background: 'transparent', color: 'var(--text-light)', borderRadius: 'var(--radius-sm)', padding: '10px 20px', fontSize: 13, fontWeight: 600, cursor: 'pointer', border: 'none' }}>Cancel</button>
                  <button style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', color: '#fff', borderRadius: 'var(--radius-sm)', padding: '10px 20px', fontSize: 13, fontWeight: 600, border: 'none', cursor: 'pointer' }}>Update Password</button>
                </div>
              </div>
            </div>
          )}
          {settingsTab === 'Appearance' && (
            <ThemeSwitcher />
          )}
          {settingsTab === 'Blocked' && (
            <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '18px 22px', borderBottom: '1px solid var(--surface)' }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 8 }}><Ban size={16} /> Blocked Users</div>
              </div>
              <div style={{ padding: '16px 22px' }}>
                <BlockedSection bare />
              </div>
            </div>
          )}
        </div>
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden', maxHeight: 'fit-content' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 0' }}>
            {settingsTabs.map((t) => (
              <button key={t} onClick={() => setSettingsTab(t)} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', borderRadius: 'var(--radius-sm)', cursor: 'pointer', fontSize: 13, fontWeight: settingsTab === t ? 700 : 500, color: settingsTab === t ? 'var(--primary)' : 'var(--text)', background: settingsTab === t ? 'linear-gradient(90deg, rgba(40, 114, 161,0.15), transparent)' : 'transparent', border: 'none', borderLeft: settingsTab === t ? '3px solid var(--primary)' : '3px solid transparent', textAlign: 'left' }}>
                {t === 'Profile' && <User size={16} />}
                {t === 'Notifications' && <Bell size={16} />}
                {t === 'Security' && <Shield size={16} />}
                {t === 'Appearance' && <Eye size={16} />}
                {t === 'Blocked' && <Ban size={16} />}
                {t === 'Language' && <Globe size={16} />}
                {t === 'Help & Support' && <MessageCircle size={16} />}
                {t}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function Shield(props: { size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={props.size || 24} height={props.size || 24} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  );
}

function Globe(props: { size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={props.size || 24} height={props.size || 24} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" />
      <line x1="2" y1="12" x2="22" y2="12" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </svg>
  );
}
