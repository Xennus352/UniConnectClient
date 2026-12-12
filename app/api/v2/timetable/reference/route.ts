import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { v2SharedReadOnlyCollection, ALLOWED_V2_DATABASE } from '@/lib/timetable-v2/db';
import { V2_SHARED_READONLY_COL } from '@/lib/timetable-v2/types';

export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) {
    return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  }
  if (identity.role !== 'admin') {
    return NextResponse.json({ message: 'Admin access required for Timetable V2' }, { status: 403 });
  }

  const [courses, sections, semesters, academicTerms, staff, rooms, sectionRooms, timeSlots] =
    await Promise.all([
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.courses)
        .find({})
        .sort({ semesterNo: 1, courseCode: 1 })
        .toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sections)
        .find({})
        .sort({ sectionName: 1 })
        .toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.semesters)
        .find({})
        .sort({ semesterNo: 1 })
        .toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.academicTerms).find({}).toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.staff)
        .find({})
        .sort({ staffName: 1 })
        .toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.rooms)
        .find({})
        .sort({ building: 1, roomNumber: 1 })
        .toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sectionRooms).find({}).toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.timeSlots)
        .find({})
        .sort({ displayOrder: 1, periodNo: 1 })
        .toArray(),
    ]);

  // Deduplicate semesters by semesterNo (preferring first canonical semester id)
  const seenSem = new Set<number>();
  const uniqueSemesters = [];
  for (const s of semesters) {
    const no = Number(s.semesterNo ?? 0);
    if (no > 0 && !seenSem.has(no)) {
      seenSem.add(no);
      uniqueSemesters.push({
        semesterId: String(s._id),
        semesterNo: no,
        semesterName: String(s.semesterName ?? `Semester ${no}`),
      });
    }
  }

  return NextResponse.json({
    generationVersion: 'V2',
    database: ALLOWED_V2_DATABASE,
    courses: courses.map((c) => ({
      courseId: String(c._id),
      courseCode: String(c.courseCode ?? ''),
      courseName: String(c.courseName ?? ''),
      semesterId: String(c.semesterId ?? ''),
      semesterNo: Number(c.semesterNo ?? 0),
      unitId: String(c.unitId ?? ''),
      unitCode: String(c.unitCode ?? ''),
      majorCode: String(c.majorCode ?? ''),
      isRequired: c.isRequired !== false,
    })),
    sections: sections.map((s) => ({
      sectionId: String(s._id),
      sectionName: String(s.sectionName ?? ''),
    })),
    semesters: uniqueSemesters,
    academicTerms: academicTerms.map((t) => ({
      termId: String(t._id),
      academicYear: String(t.academicYear ?? ''),
      termName: String(t.termName ?? t.academicYear ?? t._id),
      status: String(t.status ?? ''),
      isActive: Boolean(t.isActive || t.status === 'ACTIVE'),
    })),
    staff: staff.map((st) => ({
      staffId: String(st._id),
      staffNo: String(st.staffNo ?? ''),
      staffName: String(st.staffName ?? ''),
      unitId: String(st.unitId ?? ''),
      unitName: String(st.unitName ?? ''),
      positions: Array.isArray(st.positions) ? st.positions : [],
    })),
    rooms: rooms.map((r) => ({
      _id: String(r._id),
      roomNumber: String(r.roomNumber ?? ''),
      roomType: String(r.roomType ?? 'CLASS'),
      building: String(r.building ?? 'MAIN'),
      capacity: Number(r.capacity ?? 60),
      isActive: r.isActive !== false,
    })),
    sectionRooms: sectionRooms.map((sr) => ({
      semesterId: String(sr.semesterId ?? ''),
      sectionId: String(sr.sectionId ?? ''),
      roomId: String(sr.roomId ?? ''),
    })),
    timeSlots: timeSlots.map((ts) => ({
      slotId: String(ts._id),
      periodNo: Number(ts.periodNo ?? 0),
      startTime: String(ts.startTime ?? ''),
      endTime: String(ts.endTime ?? ''),
    })),
  });
}
