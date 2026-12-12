'use client';

import { useCallback, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  getCourses,
  getMajors,
  getOrganizationalUnits,
  getSemesters,
  createCourse,
  updateCourse,
  deleteCourse,
  type CourseRecord,
  type CourseRequest,
  type MajorRecord,
  type OrganizationalUnitRecord,
  type SemesterRecord,
} from '@/components/shared/api';
import { useUniversityData } from '@/components/shared/useUniversityData';
import {
  BookOpen,
  Building2,
  GraduationCap,
  Layers,
  Search,
  RotateCcw,
  Plus,
  Pencil,
  Trash2,
  X,
  Loader2,
  AlertTriangle,
} from 'lucide-react';

const selectStyle: React.CSSProperties = {
  padding: '9px 14px',
  borderRadius: 'var(--radius-sm)',
  border: '1.5px solid var(--secondary)',
  background: 'var(--surface)',
  fontSize: 14,
  color: 'var(--text)',
  fontWeight: 500,
  cursor: 'pointer',
  minWidth: 180,
};

const inputStyle: React.CSSProperties = {
  width: '100%',
  fontSize: 13,
  padding: '8px 12px',
  borderRadius: 'var(--radius-md)',
  border: '1.5px solid var(--surface-border)',
  background: 'var(--base-100)',
  color: 'var(--text)',
  outline: 'none',
};

interface CourseFormState {
  unitId: string;
  courseCode: string;
  courseName: string;
  creditUnit: string;
  majorId: string;
  semesterId: string;
  isRequired: boolean;
  displayOrder: string;
}

function emptyForm(defaultUnitId: string): CourseFormState {
  return {
    unitId: defaultUnitId,
    courseCode: '',
    courseName: '',
    creditUnit: '3',
    majorId: '',
    semesterId: '',
    isRequired: true,
    displayOrder: '0',
  };
}

function formFromCourse(c: CourseRecord): CourseFormState {
  return {
    unitId: c.unitId,
    courseCode: c.courseCode,
    courseName: c.courseName,
    creditUnit: c.creditUnit != null ? String(c.creditUnit) : '',
    majorId: c.majorId ?? '',
    semesterId: c.semesterId ?? '',
    isRequired: c.isRequired,
    displayOrder: String(c.displayOrder ?? 0),
  };
}

/** Course-code family prefix, e.g. "CST" for CST-1154, "E" for E-1101. */
const prefixOf = (courseCode: string): string =>
  String(courseCode ?? '').split('-')[0].trim().toUpperCase();

/** Display form used in the filter: single letters carry the trailing dash. */
const prefixLabel = (prefix: string): string => (prefix.length <= 1 ? `${prefix}-` : prefix);

/** Major badge tint per stored majorCode. */
const MAJOR_BADGE: Record<string, { background: string; color: string }> = {
  CST: { background: 'rgba(30,64,175,0.15)', color: '#1e40af' },
  CT: { background: 'rgba(107,33,168,0.15)', color: '#6b21a8' },
  CS: { background: 'rgba(13,148,136,0.15)', color: '#0f766e' },
};
const majorBadgeStyle = (majorCode: string): { background: string; color: string } =>
  MAJOR_BADGE[majorCode?.toUpperCase()] ?? { background: 'rgba(148,163,184,0.2)', color: '#475569' };

const isFacultyUnit = (unitName: string): boolean => /^faculty/i.test(unitName.trim());

export default function CoursesSection() {
  const [search, setSearch] = useState('');
  const [unitFilter, setUnitFilter] = useState<string>('ALL');
  const [majorFilter, setMajorFilter] = useState<string>('ALL');
  const [semesterFilter, setSemesterFilter] = useState<string>('ALL');

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<CourseRecord | null>(null);
  const [form, setForm] = useState<CourseFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmTarget, setConfirmTarget] = useState<CourseRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const {
    data: coursesData,
    loading,
    error,
    refresh: refreshCourses,
  } = useUniversityData<CourseRecord[]>(useCallback(() => getCourses(), []));
  const { data: unitsData } = useUniversityData<OrganizationalUnitRecord[]>(
    useCallback(() => getOrganizationalUnits(), [])
  );
  const { data: majorsData } = useUniversityData<MajorRecord[]>(
    useCallback(() => getMajors(), [])
  );
  const { data: semestersData } = useUniversityData<SemesterRecord[]>(
    useCallback(() => getSemesters(), [])
  );

  const courses = useMemo(() => coursesData ?? [], [coursesData]);
  const units = useMemo(() => unitsData ?? [], [unitsData]);
  const majors = useMemo(() => majorsData ?? [], [majorsData]);
  const semesters = useMemo(() => {
    const seen = new Set<number>();
    const list: SemesterRecord[] = [];
    for (const s of [...(semestersData ?? [])].sort((a, b) => a.semesterNo - b.semesterNo)) {
      if (!seen.has(s.semesterNo)) {
        seen.add(s.semesterNo);
        list.push(s);
      }
    }
    return list;
  }, [semestersData]);

  // Every faculty/department that is allowed to own courses. Administrative
  // units (Administration, Finance, Student Affairs) offer no courses.
  const academicUnits = useMemo(
    () =>
      units
        .filter((u) => (u.unitType ?? '').toUpperCase() === 'ACADEMIC')
        .slice()
        .sort((a, b) => a.unitName.localeCompare(b.unitName)),
    [units]
  );

  // Major (course-code family) filter options are derived from the catalogue
  // so the dropdown always reflects the data: CST, CT, CS, E-, M-, P-, ...
  const prefixOptions = useMemo(() => {
    const order = ['CST', 'CT', 'CS', 'E', 'M', 'P'];
    const present = [...new Set(courses.map((c) => prefixOf(c.courseCode)).filter(Boolean))];
    return present.sort((a, b) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
  }, [courses]);

  const stats = useMemo(() => {
    const faculties = academicUnits.filter((u) => isFacultyUnit(u.unitName)).length;
    const departments = academicUnits.length - faculties;
    const credits = courses.reduce((sum, c) => sum + (c.creditUnit ?? 0), 0);
    const required = courses.filter((c) => c.isRequired).length;
    return { total: courses.length, faculties, departments, credits, required };
  }, [academicUnits, courses]);

  const activeFilters =
    search.trim().length > 0 ||
    unitFilter !== 'ALL' ||
    majorFilter !== 'ALL' ||
    semesterFilter !== 'ALL';

  const resetFilters = useCallback(() => {
    setSearch('');
    setUnitFilter('ALL');
    setMajorFilter('ALL');
    setSemesterFilter('ALL');
  }, []);

  const visibleCourses = useMemo(() => {
    const q = search.trim().toLowerCase();
    return courses.filter((c) => {
      if (unitFilter !== 'ALL' && c.unitId !== unitFilter) return false;
      if (majorFilter !== 'ALL' && prefixOf(c.courseCode) !== majorFilter) return false;
      if (semesterFilter !== 'ALL' && String(c.semesterNo) !== semesterFilter) return false;
      if (q && !c.courseCode.toLowerCase().includes(q) && !c.courseName.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [courses, search, unitFilter, majorFilter, semesterFilter]);

  // One card per academic unit, each listing its courses (the same grouping
  // the generation scope uses). Empty groups drop out whenever a filter is
  // active so the page never shows hollow sections.
  const groups = useMemo(() => {
    const byUnit = new Map<string, CourseRecord[]>();
    for (const c of visibleCourses) {
      const list = byUnit.get(c.unitId) ?? [];
      list.push(c);
      byUnit.set(c.unitId, list);
    }
    return academicUnits
      .map((unit) => ({ unit, all: courses.filter((c) => c.unitId === unit.unitId), items: byUnit.get(unit.unitId) ?? [] }))
      .filter((g) => (activeFilters ? g.items.length > 0 : true));
  }, [academicUnits, courses, visibleCourses, activeFilters]);

  const openCreate = (presetUnitId?: string) => {
    const defaultUnitId =
      presetUnitId ||
      (unitFilter !== 'ALL' ? unitFilter : academicUnits[0]?.unitId ?? '');
    setEditing(null);
    setForm(emptyForm(defaultUnitId));
    setModalOpen(true);
  };

  const openEdit = (course: CourseRecord) => {
    setEditing(course);
    setForm(formFromCourse(course));
    setModalOpen(true);
  };

  const saveCourse = async () => {
    if (!form || saving) return;
    const credit = Number(form.creditUnit);
    if (!form.unitId) {
      toast.error('Please select a faculty or department');
      return;
    }
    if (!form.courseCode.trim() || !form.courseName.trim() || !Number.isFinite(credit) || credit <= 0) {
      toast.error('Course code, course name and a positive credit unit are required');
      return;
    }
    const payload: CourseRequest = {
      unitId: form.unitId,
      courseCode: form.courseCode.trim(),
      courseName: form.courseName.trim(),
      creditUnit: credit,
      majorId: form.majorId || null,
      semesterId: form.semesterId || null,
      isRequired: form.isRequired,
      displayOrder: Math.max(0, Math.floor(Number(form.displayOrder) || 0)),
    };
    setSaving(true);
    try {
      if (editing) {
        await updateCourse(editing.courseId, payload);
        toast.success('Course updated');
      } else {
        await createCourse(payload);
        toast.success('Course created');
      }
      setModalOpen(false);
      setForm(null);
      await refreshCourses();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save course');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!confirmTarget || deleting) return;
    setDeleting(true);
    try {
      await deleteCourse(confirmTarget.courseId);
      toast.success('Course deleted');
      setConfirmTarget(null);
      await refreshCourses();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete course');
    } finally {
      setDeleting(false);
    }
  };

  const kpis = [
    { label: 'Total Courses', value: stats.total, icon: <BookOpen size={18} /> },
    { label: 'Faculties', value: stats.faculties, icon: <GraduationCap size={18} /> },
    { label: 'Departments', value: stats.departments, icon: <Building2 size={18} /> },
    { label: 'Total Credits', value: stats.credits, icon: <Layers size={18} /> },
  ];

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 18, gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 10 }}>
            <BookOpen size={24} style={{ color: 'var(--primary)' }} /> Courses
          </h1>
          <p style={{ fontSize: 14, color: 'var(--text-light)' }}>
            Every course offered by the university’s faculties and departments
          </p>
        </div>
        <button
          type="button"
          onClick={() => openCreate()}
          className="btn btn-sm gap-1.5 border-none text-white cursor-pointer"
          style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', padding: '0 16px', height: 38, fontWeight: 700 }}
        >
          <Plus size={15} /> Add New Course
        </button>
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--divider)', padding: '9px 16px', borderRadius: 'var(--radius-md)', border: '1.5px solid var(--secondary)', flex: 1, minWidth: 220, maxWidth: 340 }}>
          <Search size={14} style={{ color: 'var(--text-lighter)' }} />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search course code or name…"
            aria-label="Search courses"
            style={{ border: 'none', background: 'none', outline: 'none', fontSize: 13, width: '100%', color: 'var(--text)', fontWeight: 500 }}
          />
        </div>
        <select
          aria-label="Department or faculty"
          value={unitFilter}
          onChange={(e) => setUnitFilter(e.target.value)}
          style={selectStyle}
        >
          <option value="ALL">All departments &amp; faculties</option>
          {academicUnits.map((u) => (
            <option key={u.unitId} value={u.unitId}>{u.unitName} ({u.unitCode})</option>
          ))}
        </select>
        <select
          aria-label="Major"
          value={majorFilter}
          onChange={(e) => setMajorFilter(e.target.value)}
          style={selectStyle}
        >
          <option value="ALL">All majors</option>
          {prefixOptions.map((prefix) => (
            <option key={prefix} value={prefix}>{prefixLabel(prefix)}</option>
          ))}
        </select>
        <select
          aria-label="Semester"
          value={semesterFilter}
          onChange={(e) => setSemesterFilter(e.target.value)}
          style={{ ...selectStyle, minWidth: 145 }}
        >
          <option value="ALL">All semesters</option>
          {semesters.map((s) => (
            <option key={s.semesterId} value={String(s.semesterNo)}>Semester {s.semesterNo}</option>
          ))}
        </select>
        {activeFilters && (
          <button
            type="button"
            onClick={resetFilters}
            className="cursor-pointer"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600, color: 'var(--primary)', background: 'transparent', border: '1.5px solid var(--surface-border)', borderRadius: 'var(--radius-sm)', padding: '8px 14px' }}
          >
            <RotateCcw size={13} /> Reset
          </button>
        )}
      </div>

      {loading && courses.length === 0 && <div style={{ fontSize: 13, color: 'var(--text-light)', marginBottom: 12 }}>Loading courses…</div>}
      {error && courses.length === 0 && <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 12 }}>University server unreachable — retrying…</div>}

      {!loading && groups.length === 0 && (
        <div className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', padding: 40, textAlign: 'center' }}>
          <BookOpen size={30} className="mx-auto mb-3 opacity-30" />
          <p style={{ fontSize: 13.5, color: 'var(--text-lighter)', margin: 0 }}>No courses match your filters</p>
          {activeFilters && (
            <button onClick={resetFilters} className="cursor-pointer" style={{ marginTop: 14, fontSize: 13, fontWeight: 600, color: 'var(--primary)', background: 'transparent', border: '1.5px solid var(--surface-border)', borderRadius: 'var(--radius-sm)', padding: '8px 16px' }}>
              Reset Filters
            </button>
          )}
        </div>
      )}

      <div style={{ display: 'grid', gap: 16 }}>
        {groups.map(({ unit, all, items }) => {
          const unitCredits = items.reduce((sum, c) => sum + (c.creditUnit ?? 0), 0);
          const unitIsFaculty = isFacultyUnit(unit.unitName);
          const UnitIcon = unitIsFaculty ? GraduationCap : Building2;
          return (
            <section key={unit.unitId} className="bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '14px 18px', borderBottom: '1px solid var(--surface)', flexWrap: 'wrap' }}>
                <span style={{ width: 38, height: 38, borderRadius: 'var(--radius-md)', background: 'var(--secondary-lighter)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--primary)', flexShrink: 0 }}>
                  <UnitIcon size={19} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)', lineHeight: 1.25 }}>{unit.unitName}</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-lighter)', letterSpacing: '0.5px' }}>{unit.unitCode}</span>
                    <span style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: '0.5px', textTransform: 'uppercase', color: unitIsFaculty ? '#6b21a8' : '#0f766e', background: unitIsFaculty ? 'rgba(107,33,168,0.12)' : 'rgba(13,148,136,0.12)', borderRadius: 999, padding: '2px 8px' }}>
                      {unitIsFaculty ? 'Faculty' : 'Department'}
                    </span>
                  </div>
                </div>
                <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-light)', whiteSpace: 'nowrap' }}>
                    {activeFilters && items.length !== all.length ? `${items.length} of ${all.length}` : `${items.length}`} courses · {unitCredits} credits
                  </span>
                  <button
                    type="button"
                    onClick={() => openCreate(unit.unitId)}
                    className="btn btn-xs btn-ghost gap-1 cursor-pointer"
                    style={{ color: 'var(--primary)', border: '1px solid var(--surface-border)', fontWeight: 700 }}
                  >
                    <Plus size={12} /> Add
                  </button>
                </div>
              </div>
              {items.length === 0 ? (
                <div style={{ padding: '18px', fontSize: 12.5, color: 'var(--text-lighter)' }}>No courses in this department yet.</div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', minWidth: 740, borderCollapse: 'collapse', fontSize: 13 }}>
                    <thead>
                      <tr style={{ textAlign: 'left' }}>
                        {['Code', 'Course', 'Sem', 'Major', 'Credits', 'Type', 'Actions'].map((h, i) => (
                          <th
                            key={h}
                            style={{
                              fontSize: 10,
                              fontWeight: 800,
                              letterSpacing: '0.8px',
                              textTransform: 'uppercase',
                              color: 'var(--text-lighter)',
                              padding: '8px 16px',
                              borderBottom: '1.5px solid var(--surface-border)',
                              textAlign: i >= 2 && i <= 4 ? 'center' : i === 6 ? 'right' : 'left',
                            }}
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((course) => {
                        const badge = majorBadgeStyle(course.majorCode);
                        return (
                          <tr key={course.courseId} style={{ borderBottom: '1px solid var(--divider)' }}>
                            <td style={{ padding: '9px 16px', fontWeight: 700, color: 'var(--accent)', whiteSpace: 'nowrap' }}>{course.courseCode}</td>
                            <td style={{ padding: '9px 16px', color: 'var(--text)' }}>{course.courseName}</td>
                            <td style={{ padding: '9px 16px', textAlign: 'center', color: 'var(--text)', whiteSpace: 'nowrap' }}>Sem {course.semesterNo}</td>
                            <td style={{ padding: '9px 16px', textAlign: 'center' }}>
                              <span style={{ display: 'inline-block', fontSize: 11, padding: '3px 10px', borderRadius: 20, fontWeight: 700, letterSpacing: '0.3px', background: badge.background, color: badge.color }}>{course.majorCode || '—'}</span>
                            </td>
                            <td style={{ padding: '9px 16px', textAlign: 'center', color: 'var(--text)' }}>{course.creditUnit ?? '—'}</td>
                            <td style={{ padding: '9px 16px' }}>
                              <span style={{ display: 'inline-block', fontSize: 10.5, padding: '3px 10px', borderRadius: 20, fontWeight: 700, letterSpacing: '0.3px', textTransform: 'uppercase', background: course.isRequired ? 'rgba(30,64,175,0.15)' : 'rgba(148,163,184,0.2)', color: course.isRequired ? '#1e40af' : '#64748b' }}>
                                {course.isRequired ? 'Required' : 'Elective'}
                              </span>
                            </td>
                            <td style={{ padding: '6px 16px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                              <button
                                type="button"
                                onClick={() => openEdit(course)}
                                className="btn btn-xs btn-ghost gap-1 cursor-pointer"
                                style={{ color: 'var(--primary)', fontWeight: 700 }}
                              >
                                <Pencil size={12} /> Edit
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmTarget(course)}
                                className="btn btn-xs btn-ghost gap-1 cursor-pointer"
                                style={{ color: '#dc2626', fontWeight: 700 }}
                              >
                                <Trash2 size={12} /> Delete
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          );
        })}
      </div>

      {modalOpen && form && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(8, 18, 26, 0.45)', backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)' }}>
          <div className="bg-base-100 w-full max-w-lg" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-lg)', overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 20px', borderBottom: '1px solid var(--surface)' }}>
              <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 8 }}>
                <BookOpen size={15} style={{ color: 'var(--primary)' }} /> {editing ? 'Update Course' : 'Add New Course'}
              </div>
              <button type="button" onClick={() => setModalOpen(false)} className="btn btn-ghost btn-sm btn-circle cursor-pointer" style={{ color: 'var(--text-light)' }}>
                <X size={15} />
              </button>
            </div>
            <div style={{ padding: '16px 20px', display: 'grid', gap: 12 }}>
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-light)', display: 'block', marginBottom: 5 }}>Faculty / Department *</label>
                <select
                  value={form.unitId}
                  onChange={(e) => setForm({ ...form, unitId: e.target.value })}
                  className="cursor-pointer"
                  style={inputStyle}
                >
                  <option value="">Select faculty / department</option>
                  {academicUnits.map((u) => (
                    <option key={u.unitId} value={u.unitId}>{u.unitName} ({u.unitCode})</option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3" style={{ gridTemplateColumns: '1fr 1.4fr' }}>
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-light)', display: 'block', marginBottom: 5 }}>Course code *</label>
                  <input value={form.courseCode} onChange={(e) => setForm({ ...form, courseCode: e.target.value })} placeholder="e.g. CS-3124" style={inputStyle} />
                </div>
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-light)', display: 'block', marginBottom: 5 }}>Course name *</label>
                  <input value={form.courseName} onChange={(e) => setForm({ ...form, courseName: e.target.value })} placeholder="e.g. Database Management Systems" style={inputStyle} />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-light)', display: 'block', marginBottom: 5 }}>Credit units *</label>
                  <input type="number" min={1} value={form.creditUnit} onChange={(e) => setForm({ ...form, creditUnit: e.target.value })} style={inputStyle} />
                </div>
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-light)', display: 'block', marginBottom: 5 }}>Semester</label>
                  <select value={form.semesterId} onChange={(e) => setForm({ ...form, semesterId: e.target.value })} className="cursor-pointer" style={inputStyle}>
                    <option value="">Not set</option>
                    {semesters.map((s) => (
                      <option key={s.semesterId} value={s.semesterId}>Semester {s.semesterNo}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-light)', display: 'block', marginBottom: 5 }}>Display order</label>
                  <input type="number" min={0} value={form.displayOrder} onChange={(e) => setForm({ ...form, displayOrder: e.target.value })} style={inputStyle} />
                </div>
              </div>
              <div>
                <label style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-light)', display: 'block', marginBottom: 5 }}>Major</label>
                <select value={form.majorId} onChange={(e) => setForm({ ...form, majorId: e.target.value })} className="cursor-pointer" style={inputStyle}>
                  <option value="">No major</option>
                  {majors.map((m) => (
                    <option key={m.majorId} value={m.majorId}>{m.majorCode} — {m.majorName}</option>
                  ))}
                </select>
              </div>
              <label className="flex items-center gap-2 cursor-pointer" style={{ fontSize: 13, color: 'var(--text)', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={form.isRequired}
                  onChange={(e) => setForm({ ...form, isRequired: e.target.checked })}
                  style={{ width: 15, height: 15, accentColor: 'var(--primary)' }}
                />
                Core / required course (not an elective)
              </label>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, padding: '14px 20px', borderTop: '1px solid var(--surface)' }}>
              <button type="button" onClick={() => setModalOpen(false)} className="btn btn-ghost btn-sm cursor-pointer" style={{ color: 'var(--text-light)' }}>Cancel</button>
              <button
                type="button"
                onClick={saveCourse}
                disabled={saving}
                className="btn btn-sm gap-1.5 border-none text-white cursor-pointer disabled:opacity-60"
                style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))' }}
              >
                {saving && <Loader2 size={13} className="animate-spin" />}
                {editing ? 'Save changes' : 'Add course'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(8, 18, 26, 0.45)', backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)' }}>
          <div className="bg-base-100 w-full max-w-md" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-lg)', overflow: 'hidden' }}>
            <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--surface)' }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertTriangle size={15} style={{ color: '#dc2626' }} /> Delete course
              </div>
            </div>
            <div style={{ padding: '16px 20px' }}>
              <p style={{ fontSize: 13, color: 'var(--text-light)', margin: 0 }}>
                Are you sure you want to delete <strong style={{ color: 'var(--text)' }}>{confirmTarget.courseCode}</strong> —{' '}
                {confirmTarget.courseName}? This cannot be undone.
              </p>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
                <button
                  type="button"
                  onClick={() => setConfirmTarget(null)}
                  disabled={deleting}
                  className="btn btn-ghost btn-sm cursor-pointer disabled:opacity-50"
                  style={{ color: 'var(--text-light)' }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleDelete}
                  disabled={deleting}
                  className="btn btn-sm gap-1.5 text-white border-none cursor-pointer disabled:opacity-50"
                  style={{ background: 'linear-gradient(var(--danger), var(--danger-dark))' }}
                >
                  {deleting ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                  Delete course
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
