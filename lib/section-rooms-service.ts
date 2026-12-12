// =============================================================================
// lib/section-rooms-service.ts
//
// DB loader shared by the section-rooms HTTP route and the seed script.
// Server-side only in practice (it takes a Mongo `Db`), but it has no
// `server-only` import so the plain-node seed script can load it too.
//
// A "pair" is a (semester, section) combination that actually needs a home
// room. Pairs are derived from:
//   1. active teaching assignments (their course supplies the semester),
//   2. students (covers sections that have no assignment yet, e.g. Semester 8),
//   3. existing `sectionRooms` rows (so an override is never hidden).
// =============================================================================

import type { Db } from 'mongodb';
import {
  orderSectionRoomPairs,
  sectionNameFromId,
  sectionRoomKey,
  semesterNoFromId,
  type SectionRoomPair,
  type SectionRoomRoom,
  type SectionRoomRow,
} from './section-rooms.ts';

const SECTIONS_COLLECTION = 'sections';
const SEMESTERS_COLLECTION = 'semesters';
const ROOMS_COLLECTION = 'rooms';
const TEACHING_ASSIGNMENTS_COLLECTION = 'teachingAssignments';
const COURSES_COLLECTION = 'courses';
const STUDENTS_COLLECTION = 'students';
const SECTION_ROOMS_COLLECTION = 'sectionRooms';

interface SemesterDoc {
  _id: string;
  semesterNo?: number | null;
}

interface SectionDoc {
  _id: string;
  sectionName?: string | null;
}

interface TeachingAssignmentDoc {
  courseId?: string | null;
  sectionId?: string | null;
  assignmentStatus?: string | null;
}

interface CourseDoc {
  _id: string;
  semesterId?: string | null;
  semesterNo?: number | null;
}

interface StudentPairDoc {
  _id: {
    semesterId?: string | null;
    sectionId?: string | null;
  };
}

export interface SectionRoomState {
  rooms: SectionRoomRoom[];
  pairs: SectionRoomPair[];
  configuredRoomIdByKey: Map<string, string>;
  rows: SectionRoomRow[];
}

export async function loadSectionRoomState(db: Db): Promise<SectionRoomState> {
  const [semesterDocs, sectionDocs, roomDocs, assignmentDocs, courseDocs, studentPairs, rows] =
    await Promise.all([
      db.collection<SemesterDoc>(SEMESTERS_COLLECTION).find({}).toArray(),
      db.collection<SectionDoc>(SECTIONS_COLLECTION).find({}).toArray(),
      db.collection<SectionRoomRoom>(ROOMS_COLLECTION).find({}).toArray(),
      db
        .collection<TeachingAssignmentDoc>(TEACHING_ASSIGNMENTS_COLLECTION)
        .find({ assignmentStatus: { $ne: 'CANCELLED' } })
        .toArray(),
      db.collection<CourseDoc>(COURSES_COLLECTION).find({}).toArray(),
      db
        .collection<StudentPairDoc>(STUDENTS_COLLECTION)
        .aggregate<StudentPairDoc>([
          { $group: { _id: { semesterId: '$semesterId', sectionId: '$sectionId' } } },
        ])
        .toArray(),
      db.collection<SectionRoomRow>(SECTION_ROOMS_COLLECTION).find({}).toArray(),
    ]);

  const semesterById = new Map(semesterDocs.map((doc) => [doc._id, doc]));
  const sectionById = new Map(sectionDocs.map((doc) => [doc._id, doc]));
  const courseById = new Map(courseDocs.map((doc) => [doc._id, doc]));

  const pairByKey = new Map<string, SectionRoomPair>();
  const addPair = (
    semesterId: string | null | undefined,
    semesterNo: number | null | undefined,
    sectionId: string | null | undefined,
    sectionName?: string | null,
  ): void => {
    if (!semesterId || !sectionId) return;
    const resolvedNo =
      typeof semesterNo === 'number' && Number.isFinite(semesterNo) && semesterNo > 0
        ? semesterNo
        : semesterNoFromId(semesterId);
    if (resolvedNo === null) return;
    const key = sectionRoomKey(semesterId, sectionId);
    if (pairByKey.has(key)) return;
    const name =
      typeof sectionName === 'string' && sectionName.trim()
        ? sectionName.trim().toUpperCase()
        : sectionNameFromId(sectionId);
    pairByKey.set(key, {
      semesterId,
      semesterNo: resolvedNo,
      sectionId,
      sectionName: name,
    });
  };

  // 1. Teaching assignments — the course determines the semester.
  for (const assignment of assignmentDocs) {
    if (!assignment.courseId || !assignment.sectionId) continue;
    const course = courseById.get(assignment.courseId);
    if (!course?.semesterId) continue;
    const semesterNo =
      course.semesterNo ??
      semesterById.get(course.semesterId)?.semesterNo ??
      semesterNoFromId(course.semesterId);
    addPair(
      course.semesterId,
      semesterNo,
      assignment.sectionId,
      sectionById.get(assignment.sectionId)?.sectionName,
    );
  }

  // 2. Students — catches sections that have a cohort but no assignment yet.
  for (const student of studentPairs) {
    const semesterId = student._id?.semesterId;
    const sectionId = student._id?.sectionId;
    if (!semesterId || !sectionId) continue;
    const semesterNo =
      semesterById.get(semesterId)?.semesterNo ?? semesterNoFromId(semesterId);
    addPair(semesterId, semesterNo, sectionId, sectionById.get(sectionId)?.sectionName);
  }

  // 3. Existing overrides.
  for (const row of rows) {
    addPair(row.semesterId, row.semesterNo, row.sectionId, row.sectionName);
  }

  return {
    rooms: roomDocs.map((room) => ({
      _id: room._id,
      roomNumber: room.roomNumber,
      roomType: room.roomType,
      building: room.building,
      capacity: room.capacity,
      isActive: room.isActive,
    })),
    pairs: orderSectionRoomPairs([...pairByKey.values()]),
    configuredRoomIdByKey: new Map(
      rows.map((row) => [sectionRoomKey(row.semesterId, row.sectionId), row.roomId]),
    ),
    rows,
  };
}
