// lib/generation/room-allocation.test.ts
//
// Pure allocator tests — no database required.
// Run with: node --experimental-transform-types --test lib/generation/room-allocation.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateRooms,
  validateRoomAllocation,
  floorOfRoomNumber,
  buildingForSemester,
  type RoomAllocRecord,
} from './room-allocation.ts';

const ROOMS: RoomAllocRecord[] = [
  { _id: 'room-MAIN-M101', roomNumber: 'M101', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'room-MAIN-M106', roomNumber: 'M106', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'room-MAIN-M107', roomNumber: 'M107', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'room-MAIN-M108', roomNumber: 'M108', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'room-MAIN-M109', roomNumber: 'M109', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'room-MAIN-M203', roomNumber: 'M203', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'room-MAIN-M304', roomNumber: 'M304', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'room-NEW-N101', roomNumber: 'N101', roomType: 'CLASS', building: 'NEW', capacity: 60, isActive: true },
  { _id: 'room-NEW-N201', roomNumber: 'N201', roomType: 'CLASS', building: 'NEW', capacity: 60, isActive: true },
  { _id: 'room-NEW-N301', roomNumber: 'N301', roomType: 'CLASS', building: 'NEW', capacity: 60, isActive: true },
  { _id: 'room-NEW-T101', roomNumber: 'T101', roomType: 'THEATRE', building: 'NEW', capacity: 120, isActive: true },
  { _id: 'room-NEW-T102', roomNumber: 'T102', roomType: 'THEATRE', building: 'NEW', capacity: 120, isActive: true },
];

const row = (overrides: Record<string, unknown> = {}) => ({
  scheduleType: 'COURSE',
  meetingType: 'LECTURE' as const,
  dayOfWeek: 1,
  startPeriodNo: 1,
  endPeriodNo: 2,
  courseCode: 'CST-1001',
  semesterId: 'semester-2',
  semesterNo: 2,
  sectionIds: ['section-A'],
  teachingAssignmentId: 'ta-1',
  teachingGroupId: null,
  ...overrides,
});

const cohortMap: Record<string, number> = {
  'semester-2|section-A': 21, 'semester-2|section-B': 20, 'semester-2|section-C': 21,
  'semester-4|section-A': 17, 'semester-4|section-B': 16, 'semester-4|section-C': 6, 'semester-4|section-CT': 21,
  'semester-6|section-A': 17, 'semester-6|section-B': 16, 'semester-6|section-C': 6, 'semester-6|section-CT': 21,
};

const requiredCapacity = (semesterId: string | null, sectionIds: string[]) => {
  if (!semesterId) return null;
  let sum = 0;
  for (const s of sectionIds) {
    const n = cohortMap[`${semesterId}|${s}`];
    if (n === undefined) return null;
    sum += n;
  }
  return sum;
};
const cohortOf = (row: { semesterId?: string | null; sectionIds: string[] }) =>
  requiredCapacity(row.semesterId ?? null, row.sectionIds);

const roomById = (roomId: string) => ROOMS.find((room) => room._id === roomId)!;

test('floor derivation: 1xx ground, 2xx second floor, 3xx third floor', () => {
  assert.equal(floorOfRoomNumber('M106'), 0);
  assert.equal(floorOfRoomNumber('N101'), 0);
  assert.equal(floorOfRoomNumber('M203'), 2);
  assert.equal(floorOfRoomNumber('M304'), 3);
  assert.equal(floorOfRoomNumber('T101'), 0);
  assert.equal(floorOfRoomNumber('bad'), null);
});

test('building rule: semesters 1–4 NEW, 5–8 MAIN', () => {
  assert.equal(buildingForSemester(2), 'NEW');
  assert.equal(buildingForSemester(4), 'NEW');
  assert.equal(buildingForSemester(6), 'MAIN');
  assert.equal(buildingForSemester(8), 'MAIN');
});

test('LAB sessions receive LAB rooms only', () => {
  const lab = row({ meetingType: 'LAB', courseCode: 'CST-1212', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const { rows, issues } = allocateRooms([lab], { rooms: ROOMS, requiredCapacity: cohortOf });
  assert.equal(issues.length, 0);
  assert.equal(rows[0].roomType, 'LAB');
  assert.ok(rows[0].roomId?.includes('M106') || rows[0].roomId?.includes('M109'));
});

test('LECTURE without a home-room mapping falls back to the semester building', () => {
  const s2 = row({ semesterId: 'semester-2', semesterNo: 2, dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const s6 = row({ semesterId: 'semester-6', semesterNo: 6, dayOfWeek: 2, startPeriodNo: 1, endPeriodNo: 2 });
  const { rows, issues } = allocateRooms([s2, s6], { rooms: ROOMS, requiredCapacity: cohortOf });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.equal(rows[0].building, 'NEW');
  assert.equal(rows[1].building, 'MAIN');
});

test('single-section lecture uses the section home room', () => {
  const s = row({ semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'] });
  const { rows, issues } = allocateRooms([s], {
    rooms: ROOMS,
    requiredCapacity: cohortOf,
    homeRoomFor: () => roomById('room-MAIN-M203'),
  });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.equal(rows[0].roomId, 'room-MAIN-M203');
  assert.equal(rows[0].roomNumber, 'M203');
});

test('a home room too small for the cohort fails instead of scattering the section', () => {
  const s = row({ semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'] });
  const { rows, issues } = allocateRooms([s], {
    rooms: ROOMS,
    requiredCapacity: () => 80,
    homeRoomFor: () => roomById('room-MAIN-M203'),
  });
  assert.equal(rows[0].roomId, null);
  assert.equal(issues.length, 1);
  assert.match(issues[0].reason, /too small/i);
});

test('an occupied home room fails with a mapping hint instead of moving the section', () => {
  const first = row({ courseCode: 'AAA', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'] });
  const second = row({ courseCode: 'BBB', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const { rows, issues } = allocateRooms([first, second], {
    rooms: ROOMS,
    requiredCapacity: cohortOf,
    homeRoomFor: () => roomById('room-MAIN-M203'),
  });
  assert.equal(issues.length, 1);
  assert.match(issues[0].reason, /already occupied/i);
  assert.equal(rows.filter((r) => r.roomId === 'room-MAIN-M203').length, 1);
});

test('the home-room conflict message names the blocking row', () => {
  const first = row({ courseCode: 'AAA', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'] });
  const second = row({ courseCode: 'BBB', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const { issues } = allocateRooms([first, second], {
    rooms: ROOMS,
    requiredCapacity: cohortOf,
    homeRoomFor: () => roomById('room-MAIN-M203'),
  });
  assert.equal(issues.length, 1);
  // The blocker is named so the operator does not have to guess.
  assert.match(issues[0].reason, /AAA/);
  assert.match(issues[0].reason, /sections section-A/);
  // The same section is booked twice: that is a scheduling conflict, NOT a
  // broken section-room mapping, so the mapping hint must not be used.
  assert.match(issues[0].reason, /double-books this cohort/);
  assert.doesNotMatch(issues[0].reason, /section-room mapping/);
});

test('two sections mapped to the same home room point at the mapping', () => {
  const first = row({ courseCode: 'AAA', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'] });
  const second = row({ courseCode: 'BBB', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-B'], dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const { issues } = allocateRooms([first, second], {
    rooms: ROOMS,
    requiredCapacity: cohortOf,
    // Both sections are (wrongly) mapped to the same classroom.
    homeRoomFor: () => roomById('room-MAIN-M203'),
  });
  assert.equal(issues.length, 1);
  assert.match(issues[0].reason, /section-room mapping/);
  assert.match(issues[0].reason, /AAA/);
});

test('combined Sem2 A+B+C (62 > 60) is assigned a theatre', () => {
  const combined = row({ semesterId: 'semester-2', semesterNo: 2, sectionIds: ['section-A', 'section-B', 'section-C'], teachingGroupId: 'tag-ABC', courseCode: 'CST-1241' });
  const { rows, issues } = allocateRooms([combined], { rooms: ROOMS, requiredCapacity: cohortOf });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.equal(rows[0].roomType, 'THEATRE');
  assert.equal(rows[0].roomCapacity, 120);
});

test('combined Sem4 A+B (33) still uses a theatre, never a classroom', () => {
  const combined = row({ semesterId: 'semester-4', semesterNo: 4, sectionIds: ['section-A', 'section-B'], teachingGroupId: 'tag-AB', courseCode: 'CST-2241' });
  const { rows, issues } = allocateRooms([combined], { rooms: ROOMS, requiredCapacity: () => 33 });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.equal(rows[0].roomType, 'THEATRE');
});

test('every weekly session of a combined group prefers the same theatre', () => {
  const first = row({
    courseCode: 'CST-2241', semesterId: 'semester-4', semesterNo: 4,
    sectionIds: ['section-A', 'section-B'], teachingGroupId: 'tag-AB',
    dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2,
  });
  const second = row({
    courseCode: 'CST-2241', semesterId: 'semester-4', semesterNo: 4,
    sectionIds: ['section-A', 'section-B'], teachingGroupId: 'tag-AB',
    dayOfWeek: 3, startPeriodNo: 1, endPeriodNo: 2,
  });
  const { rows, issues } = allocateRooms([first, second], { rooms: ROOMS, requiredCapacity: () => 33 });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.equal(rows[0].roomId, rows[1].roomId);
  assert.equal(rows[0].roomType, 'THEATRE');
});

test('every weekly session of a lab course prefers the same laboratory', () => {
  const first = row({ meetingType: 'LAB', courseCode: 'CST-1212', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const second = row({ meetingType: 'LAB', courseCode: 'CST-1212', dayOfWeek: 3, startPeriodNo: 1, endPeriodNo: 2 });
  const { rows, issues } = allocateRooms([first, second], { rooms: ROOMS, requiredCapacity: cohortOf });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.equal(rows[0].roomId, rows[1].roomId);
  assert.equal(rows[0].roomType, 'LAB');
});

// ---------------------------------------------------------------------------
// Laboratories are shared by every lab course (M106–M109). No room is owned
// by a department, faculty or unit: any lab course may use any of the four
// labs. The same lab is still preferred for all weekly sessions of a course.
// ---------------------------------------------------------------------------

test('lab courses share the four laboratories — no department/faculty ownership', () => {
  // These course codes cover the old ITSM/FCS/FIS/CT families. All four are
  // placed in the same weekly window, so they must occupy all four labs —
  // none of them may be forced into a family-owned room.
  const sessions = ['CST-1154', 'CST-1212', 'FIS-9999', 'CT-2236'].map((courseCode) =>
    row({ meetingType: 'LAB', courseCode, dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
  );
  const { rows, issues } = allocateRooms(sessions, {
    rooms: ROOMS,
    requiredCapacity: () => 20,
  });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.deepEqual(
    rows.map((r) => r.roomNumber).slice().sort(),
    ['M106', 'M107', 'M108', 'M109'],
  );
  for (const r of rows) assert.equal(r.roomType, 'LAB');
});

test('the same lab is preferred for every weekly session of a lab course', () => {
  // Previously the CT family was forced into M109. Without family ownership a
  // CT course may take any free lab and should keep it across its sessions.
  const sessions = [1, 3, 5].map((dayOfWeek) =>
    row({ meetingType: 'LAB', courseCode: 'CT-2236', dayOfWeek, startPeriodNo: 1, endPeriodNo: 2 }),
  );
  const { rows, issues } = allocateRooms(sessions, { rooms: ROOMS, requiredCapacity: () => 20 });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.deepEqual(rows.map((r) => r.roomNumber), [rows[0].roomNumber, rows[0].roomNumber, rows[0].roomNumber]);
});

test('two lab courses in the same period get distinct labs', () => {
  const first = row({ meetingType: 'LAB', courseCode: 'CST-1212', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const second = row({ meetingType: 'LAB', courseCode: 'FIS-9999', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const { rows, issues } = allocateRooms([first, second], {
    rooms: ROOMS,
    requiredCapacity: () => 20,
  });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.notEqual(rows[0].roomId, rows[1].roomId);
});

test('theatres are never assigned to ordinary single-section classes even when free', () => {
  const single = row({ semesterId: 'semester-2', semesterNo: 2 });
  const { rows } = allocateRooms([single], { rooms: ROOMS, requiredCapacity: () => 21 });
  assert.equal(rows[0].roomType, 'CLASS');
});

test('a room is never double-booked across rows in one generation', () => {
  const a = row({ courseCode: 'AAA', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const b = row({ courseCode: 'BBB', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 });
  const { rows, issues } = allocateRooms([a, b], { rooms: ROOMS, requiredCapacity: () => 20 });
  assert.equal(issues.length, 0);
  assert.notEqual(rows[0].roomId, rows[1].roomId);
});

test('LAB capacity 50 is enforced when cohort exceeds it', () => {
  const bigLab = row({ meetingType: 'LAB', courseCode: 'CST-BIGLAB', sectionIds: ['section-A', 'section-B', 'section-C'] });
  const { rows, issues } = allocateRooms([bigLab], { rooms: ROOMS, requiredCapacity: () => 62 });
  assert.equal(rows[0].roomId ?? null, null, 'no LAB room fits 62 — nothing assigned');
  assert.equal(issues.length, 1);
  assert.match(issues[0].reason, /LAB room/i);
});

test('unknown cohort marks capacityStatus UNKNOWN, room still assigned by type/building', () => {
  const s = row({ semesterId: 'semester-2', semesterNo: 2 });
  const { rows, issues } = allocateRooms([s], { rooms: ROOMS, requiredCapacity: () => null });
  assert.equal(issues.length, 0);
  assert.equal(rows[0].capacityStatus, 'UNKNOWN');
  assert.equal(rows[0].cohortSize, null);
  assert.ok(rows[0].roomId);
});

test('deterministic: allocating twice yields identical assignment', () => {
  const input = [
    row({ courseCode: 'B-C', dayOfWeek: 3, startPeriodNo: 3, endPeriodNo: 4, teachingAssignmentId: 'ta-b' }),
    row({ courseCode: 'A-C', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2, teachingAssignmentId: 'ta-a' }),
    row({ meetingType: 'LAB', courseCode: 'L-C', dayOfWeek: 2, startPeriodNo: 3, endPeriodNo: 4 }),
  ];
  const first = allocateRooms(input, { rooms: ROOMS, requiredCapacity: () => 21 });
  const second = allocateRooms(input, { rooms: ROOMS, requiredCapacity: () => 21 });
  assert.deepEqual(first.rows.map((r) => r.roomId), second.rows.map((r) => r.roomId));
});

test('special rows (LMS/ASSIGNMENT) pass through without rooms and never count as issues', () => {
  const special = row({ scheduleType: 'LMS', courseCode: '', teachingAssignmentId: null, sectionIds: ['section-A'] });
  const { rows, issues } = allocateRooms([special], { rooms: ROOMS, requiredCapacity: () => 62 });
  assert.equal(issues.length, 0);
  assert.equal(rows[0].roomId, null);
});

const assigned = (overrides: Record<string, unknown>, roomId: string) => {
  const room = roomById(roomId);
  return {
    ...row(overrides),
    roomId: room._id,
    roomNumber: room.roomNumber,
    roomType: room.roomType,
    building: room.building,
    roomFloor: floorOfRoomNumber(room.roomNumber),
    roomCapacity: room.capacity,
    cohortSize: 20,
    capacityStatus: 'KNOWN' as const,
  };
};

test('validator reports LAB-in-classroom and room double-booking', () => {
  // LAB session assigned to an ordinary classroom → LAB_IN_CLASSROOM
  const labRow = assigned({ meetingType: 'LAB', courseCode: 'L-1' }, 'room-MAIN-M101');
  const labIssues = validateRoomAllocation([labRow], ROOMS, () => 20);
  assert.ok(labIssues.some((i) => i.code === 'LAB_IN_CLASSROOM'), JSON.stringify(labIssues));

  // Two Sem2 lectures in the same NEW room at the same time → ROOM_DOUBLE_BOOKED
  const doubleBooked = validateRoomAllocation(
    [
      assigned({ courseCode: 'X-1', semesterId: 'semester-2', semesterNo: 2 }, 'room-NEW-N101'),
      assigned({ courseCode: 'X-2', semesterId: 'semester-2', semesterNo: 2 }, 'room-NEW-N101'),
    ],
    ROOMS,
    () => 20,
  );
  assert.ok(doubleBooked.some((i) => i.code === 'ROOM_DOUBLE_BOOKED'), JSON.stringify(doubleBooked));

  // Capacity violation → CAPACITY_EXCEEDED
  const overloaded = validateRoomAllocation(
    [assigned({ courseCode: 'Y-1', semesterId: 'semester-2', semesterNo: 2 }, 'room-NEW-N101')],
    ROOMS,
    () => 80,
  );
  assert.ok(overloaded.some((i) => i.code === 'CAPACITY_EXCEEDED'), JSON.stringify(overloaded));
});

test('validator reports combined classes outside a theatre', () => {
  const combined = assigned(
    {
      courseCode: 'C-1', semesterId: 'semester-4', semesterNo: 4,
      sectionIds: ['section-A', 'section-B'], teachingGroupId: 'tag-AB',
    },
    'room-NEW-N101',
  );
  const issues = validateRoomAllocation([combined], ROOMS, () => 33);
  assert.ok(issues.some((i) => i.code === 'COMBINED_NOT_IN_THEATRE'), JSON.stringify(issues));
});

test('validator reports a section taught outside its home room', () => {
  const homeRoomFor = () => roomById('room-MAIN-M203');
  const misplaced = assigned(
    { courseCode: 'H-1', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'] },
    'room-MAIN-M101',
  );
  const issues = validateRoomAllocation([misplaced], ROOMS, () => 20, { homeRoomFor });
  assert.ok(issues.some((i) => i.code === 'NOT_SECTION_HOME_ROOM'), JSON.stringify(issues));

  const inHome = assigned(
    { courseCode: 'H-2', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'] },
    'room-MAIN-M203',
  );
  const clean = validateRoomAllocation([inHome], ROOMS, () => 20, { homeRoomFor });
  assert.equal(clean.length, 0, JSON.stringify(clean));
});

test('validator reports a home room in the wrong building', () => {
  const homeRoomFor = () => roomById('room-MAIN-M203');
  const wrongBuilding = assigned(
    { courseCode: 'H-3', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'] },
    'room-NEW-N101',
  );
  const issues = validateRoomAllocation([wrongBuilding], ROOMS, () => 20, { homeRoomFor });
  assert.ok(issues.some((i) => i.code === 'HOME_ROOM_WRONG_BUILDING'), JSON.stringify(issues));
});

// ---------------------------------------------------------------------------
// Elective co-location.
//
// The solver deliberately schedules all alternatives of one elective block in
// the SAME weekly window, because a student takes exactly one of them. The
// alternatives are therefore mutually exclusive: they must be able to share
// the section's home room instead of competing for it. Before this rule the
// allocator rejected every alternative but the first one and the whole
// generation failed with `room_allocation_unallocated`.
// ---------------------------------------------------------------------------

test('elective alternatives of one block share the section home room', () => {
  const block = 'semester-6|section-A';
  const alternatives = [
    row({ courseCode: 'CS-3117', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], electiveGroup: block, dayOfWeek: 1, startPeriodNo: 5, endPeriodNo: 6 }),
    row({ courseCode: 'CS-3157A', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], electiveGroup: block, dayOfWeek: 1, startPeriodNo: 5, endPeriodNo: 6 }),
    row({ courseCode: 'CS-3157B', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], electiveGroup: block, dayOfWeek: 1, startPeriodNo: 5, endPeriodNo: 6 }),
  ];
  const { rows, issues } = allocateRooms(alternatives, {
    rooms: ROOMS,
    requiredCapacity: cohortOf,
    homeRoomFor: () => roomById('room-MAIN-M203'),
  });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  for (const r of rows) {
    assert.equal(r.roomId, 'room-MAIN-M203', `${r.courseCode} must use the section home room`);
  }
});

test('elective alternatives of one block share the home room in every weekly session', () => {
  const block = 'semester-6|section-A';
  const alternatives = [
    row({ courseCode: 'CS-3117', semesterId: 'semester-6', semesterNo: 6, electiveGroup: block, dayOfWeek: 1, startPeriodNo: 5, endPeriodNo: 6 }),
    row({ courseCode: 'CS-3157A', semesterId: 'semester-6', semesterNo: 6, electiveGroup: block, dayOfWeek: 1, startPeriodNo: 5, endPeriodNo: 6 }),
    row({ courseCode: 'CS-3117', semesterId: 'semester-6', semesterNo: 6, electiveGroup: block, dayOfWeek: 4, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ courseCode: 'CS-3157A', semesterId: 'semester-6', semesterNo: 6, electiveGroup: block, dayOfWeek: 4, startPeriodNo: 1, endPeriodNo: 2 }),
  ];
  const { rows, issues } = allocateRooms(alternatives, {
    rooms: ROOMS,
    requiredCapacity: cohortOf,
    homeRoomFor: () => roomById('room-MAIN-M203'),
  });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.deepEqual(rows.map((r) => r.roomId), Array(4).fill('room-MAIN-M203'));
});

test('an elective alternative never shares a room with a different elective block', () => {
  const alternatives = [
    row({ courseCode: 'CS-3117', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], electiveGroup: 'semester-6|section-A', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ courseCode: 'CS-3215', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-B'], electiveGroup: 'semester-6|section-B', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
  ];
  const { issues } = allocateRooms(alternatives, {
    rooms: ROOMS,
    requiredCapacity: cohortOf,
    homeRoomFor: (r) => (r.sectionIds[0] === 'section-A' ? roomById('room-MAIN-M203') : roomById('room-MAIN-M101')),
  });
  // Both sections have their own home room, so this must succeed — but the
  // two blocks must never be merged into one room.
  assert.equal(issues.length, 0, JSON.stringify(issues));
});

test('an elective alternative never shares a room with a required course', () => {
  const rows = [
    row({ courseCode: 'CST-1001', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], electiveGroup: null, dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ courseCode: 'CS-3117', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], electiveGroup: 'semester-6|section-A', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
  ];
  const { issues } = allocateRooms(rows, {
    rooms: ROOMS,
    requiredCapacity: cohortOf,
    homeRoomFor: () => roomById('room-MAIN-M203'),
  });
  assert.equal(issues.length, 1, JSON.stringify(issues));
  assert.match(issues[0].reason, /already occupied/);
});

test('validator accepts co-located elective alternatives but still reports real double bookings', () => {
  const block = 'semester-6|section-A';
  const coLocated = [
    assigned({ courseCode: 'CS-3117', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], electiveGroup: block }, 'room-MAIN-M203'),
    assigned({ courseCode: 'CS-3157A', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], electiveGroup: block }, 'room-MAIN-M203'),
  ];
  const clean = validateRoomAllocation(coLocated, ROOMS, () => 17);
  assert.equal(clean.length, 0, JSON.stringify(clean));

  // A required course in the same room at the same time is still a conflict.
  const realDoubleBooking = validateRoomAllocation(
    [
      ...coLocated,
      assigned({ courseCode: 'CST-1001', semesterId: 'semester-6', semesterNo: 6, sectionIds: ['section-A'], electiveGroup: null }, 'room-MAIN-M203'),
    ],
    ROOMS,
    () => 17,
  );
  assert.ok(
    realDoubleBooking.some((i) => i.code === 'ROOM_DOUBLE_BOOKED'),
    JSON.stringify(realDoubleBooking),
  );
});

test('multi-session lab for a section never splits across M106–M109 even with overlapping labs', () => {
  // Section A PHP has 2 weekly lab sessions: Day 1 P1-2 and Day 3 P1-2.
  // Another course occupies a lab on Day 3 P1-2, and another occupies one on Day 1 P1-2.
  // Backtracking must keep BOTH of Section A PHP sessions in the EXACT same lab room.
  const rows = [
    row({ meetingType: 'LAB', courseCode: 'CST-1154', semesterId: 'semester-1', semesterNo: 1, sectionIds: ['section-A'], dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ meetingType: 'LAB', courseCode: 'CST-2113', semesterId: 'semester-3', semesterNo: 3, sectionIds: ['section-B'], dayOfWeek: 3, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ meetingType: 'LAB', courseCode: 'CS-3157A', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ meetingType: 'LAB', courseCode: 'CS-3157A', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], dayOfWeek: 3, startPeriodNo: 1, endPeriodNo: 2 }),
  ];
  const { rows: allocated, issues } = allocateRooms(rows, {
    rooms: ROOMS,
    requiredCapacity: () => 25,
  });
  assert.equal(issues.length, 0, JSON.stringify(issues));
  const phpSessions = allocated.filter((r) => r.courseCode === 'CS-3157A');
  assert.equal(phpSessions.length, 2);
  assert.equal(phpSessions[0].roomType, 'LAB');
  assert.equal(phpSessions[0].roomId, phpSessions[1].roomId, 'Section A PHP sessions must stay in the exact same lab room');
  assert.equal(validateRoomAllocation(allocated, ROOMS, () => 25).length, 0);
});

test('elective lab courses (PHP, J2EE, C#) each receive a distinct consistent lab room', () => {
  const block = 'semester-5|section-A';
  const rows = [
    // Day 1 P1-2: PHP, J2EE, C# all run as elective LABs
    row({ meetingType: 'LAB', courseCode: 'CS-3157A', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], electiveGroup: block, dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ meetingType: 'LAB', courseCode: 'CS-3117', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], electiveGroup: block, dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ meetingType: 'LAB', courseCode: 'CS-3157B', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], electiveGroup: block, dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    // Day 3 P1-2: second weekly session of PHP, J2EE, C#
    row({ meetingType: 'LAB', courseCode: 'CS-3157A', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], electiveGroup: block, dayOfWeek: 3, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ meetingType: 'LAB', courseCode: 'CS-3117', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], electiveGroup: block, dayOfWeek: 3, startPeriodNo: 1, endPeriodNo: 2 }),
    row({ meetingType: 'LAB', courseCode: 'CS-3157B', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], electiveGroup: block, dayOfWeek: 3, startPeriodNo: 1, endPeriodNo: 2 }),
  ];
  const { rows: allocated, issues } = allocateRooms(rows, {
    rooms: ROOMS,
    requiredCapacity: () => 20,
  });
  assert.equal(issues.length, 0, JSON.stringify(issues));

  const day1Rooms = allocated.filter((r) => r.dayOfWeek === 1).map((r) => r.roomNumber);
  assert.equal(new Set(day1Rooms).size, 3, 'Each elective lab course must have its own distinct lab room');

  for (const code of ['CS-3157A', 'CS-3117', 'CS-3157B']) {
    const sessions = allocated.filter((r) => r.courseCode === code);
    assert.equal(sessions[0].roomId, sessions[1].roomId, `${code} must stay in the same lab room across weekly sessions`);
  }
  assert.equal(validateRoomAllocation(allocated, ROOMS, () => 20).length, 0);
});

test('validator reports split lab course sessions and shared elective lab rooms', () => {
  const splitLab = [
    assigned({ meetingType: 'LAB', courseCode: 'CS-3157A', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }, 'room-MAIN-M106'),
    assigned({ meetingType: 'LAB', courseCode: 'CS-3157A', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], dayOfWeek: 3, startPeriodNo: 1, endPeriodNo: 2 }, 'room-MAIN-M107'),
  ];
  const splitIssues = validateRoomAllocation(splitLab, ROOMS, () => 20);
  assert.ok(splitIssues.some((i) => i.code === 'LAB_COURSE_SPLIT_ACROSS_ROOMS'), JSON.stringify(splitIssues));

  const sharedElectiveLab = [
    assigned({ meetingType: 'LAB', courseCode: 'CS-3157A', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], electiveGroup: 'semester-5|section-A', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }, 'room-MAIN-M106'),
    assigned({ meetingType: 'LAB', courseCode: 'CS-3117', semesterId: 'semester-5', semesterNo: 5, sectionIds: ['section-A'], electiveGroup: 'semester-5|section-A', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }, 'room-MAIN-M106'),
  ];
  const sharedIssues = validateRoomAllocation(sharedElectiveLab, ROOMS, () => 20);
  assert.ok(sharedIssues.some((i) => i.code === 'ROOM_DOUBLE_BOOKED'), JSON.stringify(sharedIssues));
});
