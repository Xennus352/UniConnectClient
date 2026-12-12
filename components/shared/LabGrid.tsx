'use client';

// ============================================================================
// components/shared/LabGrid.tsx
//
// Shared presentational building blocks for the lab timetable views. Used by
// the standalone Lab Timetable page (admin / lecturer / student) and by the
// "Lab Schedules" tab of the timetable-generation workspace. The grid is
// read-only: it renders persisted LAB rows only, never infers LABs from room
// names, and splits any lab that crosses lunch so no card ever occupies the
// LUNCH column.
// ============================================================================

import React from 'react';
import { DoorOpen } from 'lucide-react';
import {
  roomCaption,
  roomOnlyCaption,
  sectionsOfRow,
} from '@/components/shared/timetableRooms';
import type { ScheduleResponse } from '@/components/shared/api';

export const LAB_DAY_LABELS: Record<number, string> = {
  1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat', 7: 'Sun',
};

export const LAB_PERIOD_RANGE = (s: ScheduleResponse) =>
  `P${s.startPeriodNo}${s.startPeriodNo === s.endPeriodNo ? '' : `–P${s.endPeriodNo}`}`;

export type LabGroupMode = 'room' | 'cohort';

export interface LabGroup {
  key: string;
  title: string;
  items: ScheduleResponse[];
}

const byDayThenPeriodThenCourse = (a: ScheduleResponse, b: ScheduleResponse) =>
  a.dayOfWeek - b.dayOfWeek ||
  a.startPeriodNo - b.startPeriodNo ||
  a.courseCode.localeCompare(b.courseCode);

const cohortTitle = (semesterNo: number, sectionLabel: string) =>
  `Semester ${semesterNo} — Section ${sectionLabel}`;

/**
 * One grid per group. `room` groups labs by their lab room (rooms without an
 * assigned room are collected into a trailing "Room not assigned" group) and is
 * the default; `cohort` groups by semester + section like the published admin
 * timetable.
 */
export function groupLabRows(rows: ScheduleResponse[], mode: LabGroupMode): LabGroup[] {
  const map = new Map<string, LabGroup>();
  for (const s of rows) {
    let key: string;
    let title: string;
    if (mode === 'room') {
      const room = (s.roomNumber ?? '').trim();
      key = room ? `room|${room}` : 'room|';
      title = room ? `Lab Room ${room}` : 'Room not assigned';
    } else {
      const sectionLabel = sectionsOfRow(s).join('+') || '—';
      key = `cohort|${s.semesterNo}|${sectionLabel}`;
      title = cohortTitle(s.semesterNo, sectionLabel);
    }
    const group = map.get(key) ?? { key, title, items: [] };
    group.items.push(s);
    map.set(key, group);
  }
  const groups = [...map.values()].map((g) => ({
    ...g,
    items: g.items.slice().sort(byDayThenPeriodThenCourse),
  }));
  if (mode === 'room') {
    return groups.sort((a, b) => {
      if (a.title === 'Room not assigned') return 1;
      if (b.title === 'Room not assigned') return -1;
      return a.title.localeCompare(b.title, undefined, { numeric: true });
    });
  }
  return groups.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
}

interface LabScheduleGridsProps {
  groups: LabGroup[];
  periodLabels: string[];
  lunchLabel: string;
  emptyClassName?: string;
}

export function LabScheduleGrids({ groups, periodLabels, lunchLabel }: LabScheduleGridsProps) {
  if (groups.length === 0) return null;

  return (
    <>
      {/* Desktop: one grid per group, days as rows, periods as columns */}
      <div className="hidden md:flex md:flex-col" style={{ gap: 18 }}>
        {groups.map((group) => (
          <div
            key={group.key}
            style={{
              borderRadius: 'var(--radius-lg)',
              border: '1px solid var(--surface-border)',
              boxShadow: 'var(--shadow-sm)',
              overflow: 'hidden',
              background: 'var(--base-100)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, padding: '12px 18px', borderBottom: '1px solid var(--surface)', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 14, fontWeight: 800, color: 'var(--accent)' }}>
                {group.title}
              </span>
              <span style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-lighter)' }}>
                {group.items.length} lab {group.items.length === 1 ? 'session' : 'sessions'}
              </span>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '96px repeat(7, minmax(122px, 1fr))',
                  gap: 1,
                  background: 'var(--secondary)',
                  borderTop: '1px solid var(--secondary)',
                  minWidth: 950,
                }}
              >
                {/* Header: Day column + period columns */}
                <div style={{ gridColumn: 1, gridRow: 1, background: 'var(--secondary-lighter)', padding: '9px 10px', fontSize: 10, fontWeight: 700, color: 'var(--text-light)', letterSpacing: '0.5px', textTransform: 'uppercase', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>Day</div>
                {['P1', 'P2', 'P3', 'LUNCH', 'P4', 'P5', 'P6'].map((h, ci) => {
                  const isLunch = h === 'LUNCH';
                  return (
                    <div
                      key={h}
                      style={{
                        gridColumn: ci + 2,
                        gridRow: 1,
                        background: isLunch ? 'rgba(251,191,36,0.12)' : 'var(--secondary-lighter)',
                        padding: '8px 6px',
                        borderRadius: 6,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 2,
                      }}
                    >
                      <span style={{ fontSize: 11, fontWeight: 800, color: isLunch ? '#d97706' : 'var(--primary)', lineHeight: 1.1 }}>{h}</span>
                      {!isLunch && (
                        <span style={{ fontSize: 9.5, fontWeight: 500, color: 'var(--text-lighter)', whiteSpace: 'nowrap' }}>
                          {periodLabels[ci < 3 ? ci : ci - 1] ?? ''}
                        </span>
                      )}
                    </div>
                  );
                })}

                {/* Body: one row per day */}
                {[1, 2, 3, 4, 5].map((day) => {
                  const dayRows = group.items.filter((s) => s.dayOfWeek === day);
                  // Merge each lab into one spanning card per contiguous
                  // block of periods. A lab crossing lunch is split into a
                  // P1–P3 part and a P4–P6 part so it can never occupy the
                  // LUNCH column.
                  const segments = new Map<string, { from: number; to: number; sessions: ScheduleResponse[] }>();
                  for (const s of dayRows) {
                    const start = s.startPeriodNo;
                    const end = Math.max(start, s.endPeriodNo ?? start);
                    const parts: Array<[number, number]> = [];
                    if (start <= 3) parts.push([start, Math.min(end, 3)]);
                    if (end >= 4) parts.push([Math.max(start, 4), end]);
                    for (const [from, to] of parts) {
                      const key = `${from}-${to}`;
                      const seg = segments.get(key) ?? { from, to, sessions: [] };
                      seg.sessions.push(s);
                      segments.set(key, seg);
                    }
                  }
                  const covered = new Set<number>();
                  for (const seg of segments.values()) {
                    for (let p = seg.from; p <= seg.to; p++) covered.add(p);
                  }

                  return (
                    <React.Fragment key={`${group.key}-day-${day}`}>
                      <div style={{ gridColumn: 1, gridRow: day + 1, position: 'sticky', left: 0, background: 'var(--secondary-lighter)', padding: '10px 12px', fontSize: 12.5, fontWeight: 800, color: 'var(--accent)', borderRadius: 6, borderStyle: 'solid', borderWidth: '1.5px', borderColor: 'var(--surface-border)', display: 'flex', flexDirection: 'column', justifyContent: 'center', boxShadow: '1px 0 0 var(--surface-border)' }}>
                        {LAB_DAY_LABELS[day] ?? `Day ${day}`}
                      </div>
                      {/* LUNCH is a structural divider at grid column 5: no
                          period may ever be rendered in this column. */}
                      <div
                        style={{
                          gridColumn: 5,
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
                          LUNCH<br />{lunchLabel}
                        </span>
                      </div>
                      {[...segments.values()].map((seg) => {
                        // Grid columns: 1 = day label, 2..4 = P1..P3,
                        // 5 = LUNCH, 6..8 = P4..P6.
                        const colStart = seg.from <= 3 ? seg.from + 1 : seg.from + 2;
                        const span = seg.to - seg.from + 1;
                        const first = seg.sessions[0];
                        const codes = [...new Set(seg.sessions.map((s) => s.courseCode).filter(Boolean))];
                        const names = [...new Set(seg.sessions.map((s) => s.courseName).filter(Boolean))];
                        const rooms = [
                          ...new Set(
                            seg.sessions
                              .map((s) => s.roomNumber)
                              .filter((r): r is string => Boolean(r)),
                          ),
                        ];
                        const roomText =
                          rooms.length === 0
                            ? 'Room not assigned'
                            : rooms.length === 1
                              ? roomOnlyCaption(first)
                              : `Lab Rooms: ${rooms.join(' / ')}`;
                        const staff = [
                          ...new Set(
                            seg.sessions.flatMap((s) =>
                              s.staffNames && s.staffNames.length > 0
                                ? s.staffNames
                                : s.staffName
                                  ? [s.staffName]
                                  : [],
                            ),
                          ),
                        ];
                        const sectionText = [...new Set(seg.sessions.flatMap(sectionsOfRow))].join('+');
                        const fullRange = `P${first.startPeriodNo}${first.startPeriodNo === (first.endPeriodNo ?? first.startPeriodNo) ? '' : `–P${first.endPeriodNo}`}`;
                        const splitAcrossLunch =
                          first.startPeriodNo <= 3 && (first.endPeriodNo ?? first.startPeriodNo) >= 4;
                        const continuation = splitAcrossLunch && seg.from >= 4;
                        const tooltip = `${codes.join(' / ')}${names.length > 0 ? ` — ${names.join(' / ')}` : ''} · ${LAB_DAY_LABELS[day]} ${fullRange}${rooms.length > 0 ? ` · ${rooms.join(', ')}` : ''}${staff.length > 0 ? ` · ${staff.join(', ')}` : ''}`;
                        return (
                          <div
                            key={`${group.key}-${day}-${seg.from}-${seg.to}`}
                            title={tooltip}
                            style={{
                              gridColumn: `${colStart} / span ${span}`,
                              gridRow: `${day + 1} / span 1`,
                              background: 'linear-gradient(135deg, rgba(16,185,129,0.12), rgba(16,185,129,0.05))',
                              border: '1.5px solid rgba(16,185,129,0.35)',
                              borderRadius: 'var(--radius-md)',
                              margin: 2,
                              padding: '6px 10px',
                              minHeight: 112,
                              minWidth: 0,
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 3,
                              overflow: 'hidden',
                              boxSizing: 'border-box',
                            }}
                          >
                            <span
                              style={{
                                fontSize: 13.5,
                                fontWeight: 800,
                                color: '#059669',
                                letterSpacing: '0.2px',
                                maxWidth: '100%',
                                lineHeight: 1.25,
                                wordBreak: 'break-word',
                                textAlign: 'center',
                              }}
                            >
                              {codes.join(' / ')}
                            </span>
                            {names.length > 0 && (
                              <span
                                style={{
                                  fontSize: 9.5,
                                  fontWeight: 600,
                                  color: 'var(--text-light)',
                                  lineHeight: 1.25,
                                  maxWidth: '100%',
                                  textAlign: 'center',
                                  overflow: 'hidden',
                                  display: '-webkit-box',
                                  WebkitLineClamp: 2,
                                  WebkitBoxOrient: 'vertical',
                                }}
                              >
                                {names.join(' / ')}
                              </span>
                            )}
                            <span
                              className="badge badge-xs"
                              style={{
                                background: 'rgba(16,185,129,0.15)',
                                color: '#059669',
                                border: 'none',
                                fontWeight: 700,
                                lineHeight: 1,
                                padding: '1px 5px',
                                fontSize: 9.5,
                                letterSpacing: '0.3px',
                                textTransform: 'uppercase',
                              }}
                            >
                              {continuation ? 'Lab · cont.' : 'Lab'}
                            </span>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 3,
                                fontSize: 9.5,
                                fontWeight: 700,
                                color: rooms.length > 0 ? 'var(--text-light)' : 'var(--warning)',
                                lineHeight: 1.25,
                                maxWidth: '100%',
                                textAlign: 'center',
                              }}
                            >
                              <DoorOpen size={10} style={{ flexShrink: 0 }} />
                              {roomText}
                            </span>
                            {sectionText.includes('+') && (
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
                                {sectionText}
                              </span>
                            )}
                          </div>
                        );
                      })}
                      {[1, 2, 3, 4, 5, 6].filter((period) => !covered.has(period)).map((period) => {
                        const col = period <= 3 ? period + 1 : period + 2;
                        return (
                          <div key={`${group.key}-empty-${day}-${period}`} style={{ gridColumn: col, gridRow: day + 1, background: 'var(--surface-soft)', padding: '6px 10px', minHeight: 112 }} />
                        );
                      })}
                    </React.Fragment>
                  );
                })}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Mobile / tablet cards, one per group */}
      <div className="md:hidden">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {groups.map((group) => (
            <div
              key={`mobile-${group.key}`}
              style={{
                border: '1px solid var(--surface-border)',
                borderRadius: 'var(--radius-lg)',
                background: 'var(--base-100)',
                overflow: 'hidden',
              }}
            >
              <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--surface)', background: 'var(--surface-soft)', display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, fontWeight: 800, color: 'var(--accent)' }}>
                  {group.title}
                </span>
                <span style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-lighter)' }}>
                  {group.items.length} lab {group.items.length === 1 ? 'session' : 'sessions'}
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 10 }}>
                {group.items.map((s) => {
                  const caption = roomCaption(s);
                  return (
                    <div
                      key={s.scheduleId}
                      style={{
                        border: '1px solid var(--surface-border)',
                        borderLeft: '4px solid #059669',
                        borderRadius: 'var(--radius-md)',
                        padding: '10px 12px',
                        background: 'var(--surface-soft, var(--base-100))',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 800, color: '#059669', fontFamily: 'Consolas, Menlo, monospace', overflowWrap: 'anywhere' }}>{s.courseCode}</div>
                          <div style={{ fontSize: 12, color: 'var(--text)', fontWeight: 600, overflowWrap: 'anywhere' }}>{s.courseName}</div>
                        </div>
                        <span style={{ fontSize: 10, fontWeight: 800, color: '#059669', background: 'rgba(16,185,129,0.14)', padding: '3px 8px', borderRadius: 999, textTransform: 'uppercase', letterSpacing: '0.4px', whiteSpace: 'nowrap' }}>Lab</span>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 14px', marginTop: 8, fontSize: 11.5, color: 'var(--text-light)' }}>
                        <span>{LAB_DAY_LABELS[s.dayOfWeek] ?? `Day ${s.dayOfWeek}`} · {LAB_PERIOD_RANGE(s)} ({s.startTime}–{s.endTime})</span>
                        <span>Sem {s.semesterNo} · Section {sectionsOfRow(s).join('+') || '—'}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 11.5, color: 'var(--text)' }}>
                          {s.staffNames && s.staffNames.length > 0 ? s.staffNames.join(', ') : s.staffName || 'Staff not assigned'}
                        </span>
                        {caption.missingRoom ? (
                          <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--warning)' }}>Room not assigned</span>
                        ) : (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, fontWeight: 800, color: '#059669' }}>
                            <DoorOpen size={12} /> {s.roomNumber}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
