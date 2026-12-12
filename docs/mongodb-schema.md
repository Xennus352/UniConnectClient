# UniConnect — MongoDB schema (Neon/Postgres → Mongo)

Design for replacing the old Spring Boot + Neon (Postgres, JPA/Hibernate) backend with
Next.js route handlers over MongoDB. Scope of this document: the **academic / timetable
domain** (users, staff, students, curriculum, teaching assignments, schedules, sessions,
attendance, generations, lobbies, exam results) plus the **new `rooms` collection**.

Social / communication collections are already documented by `lib/types.ts` and are not
repeated here.

Source of truth for behaviour: `D:\UniConnect\UniConnectProductionServer\src\main\java\com\unicconnect`
(20 JPA entities, 30 services, 26 controllers) and `D:\Download\queries_documentation.md`.

---

## 1. Conventions

| Rule | Detail |
|---|---|
| `_id` | String. Natural key where one exists (`course-CST-1102`, `semester-2`, `room-MAIN-M101`), otherwise a UUID. Matches the existing seed. |
| Primary-key exposure | DTOs rename `_id` → `<entity>Id` (`majorId`, `roomId`, …). Social collections additionally keep an `id` mirror (see `lib/types.ts`); academic collections do **not**. |
| Field naming | camelCase (academic). The social domain keeps the old snake_case Supabase column names. |
| Timestamps | `Date` objects in Mongo (`createdAt`, `updatedAt`); ISO strings in DTOs. |
| No foreign keys | Referential integrity is enforced in application code (guard checks before delete, validation on write). |
| Denormalisation | Small display fields are copied onto the dependent document (e.g. `courses` carries `unitCode`, `majorCode`, `semesterNo`) to avoid `$lookup` on every read. Keep the copy updated when the source changes. |
| Enum values | Exact Java enum names (see §6). Stored as strings. |
| Registry | Every collection name lives in `COL` in `lib/mongo.ts`. |
| Indexes | Created by `scripts/seed.mjs` (idempotent `createIndex`). |

### Referencing vs embedding

| Relationship | Choice | Why |
|---|---|---|
| `teachingAssignmentGroups` → members | **Embed** `members[]` | Small (3–8), always read with the group, no independent lifecycle. Drops the old `teaching_assignment_group_members` join table. |
| `classSchedules` → teaching assignment / group | **Reference** (+ denormalised display fields) | Assignments are shared by many schedules and edited independently. |
| `classSchedules` → `rooms` | **Reference** `roomId` (+ denormalised `roomNumber`/`building`) | A room can be reassigned; the denormalised copies are only for display. |
| `attendance` → session + student | **Separate collection** | Queried per student (monthly stats) and per session (roll call); uniquely keyed `(sessionId, studentId)`. |
| `generationSessions.scopeJson` | **Embed object** `scope: { [semesterId]: sectionIds[] }` | The old `@Column String scopeJson` was a serialised map; Mongo stores it natively. |
| `classSessions` → schedule | **Reference** | Date instances are queried by date range across schedules; unbounded (52/year). |

---

## 2. Collection map (Neon table → Mongo collection)

| Old JPA entity | Neon table | Mongo collection (`COL`) | Notes |
|---|---|---|---|
| `Role` | `roles` | `roles` | `_id` = role name. |
| `User` | `users` | `users` | `_id` = `user-<staffNo>` / `user-<rollNo>`; unique `email`. |
| `OrganizationalUnit` | `organizational_units` | `organizationalUnits` | unique `unitCode`. |
| `Position` | `positions` | `positions` | |
| `Staff` | `staff` | `staff` | unique `staffNo`; carries `unitName` + `positions[]`. |
| `StaffPositionAssignment` | `staff_position_assignments` | `staffPositionAssignments` | History rows with `startDate`/`endDate`. |
| `Major` | `majors` | `majors` | |
| `Semester` | `semesters` | `semesters` | `_id` = `semester-<n>`. |
| `Section` | `sections` | `sections` | `_id` = `section-<name>`. |
| `AcademicTerm` | `academic_terms` | `academicTerms` | |
| `Student` | `students` | `students` | unique `rollNo`. |
| `Course` | `courses` | `courses` | unique `courseCode`. |
| `CourseMeetingRequirement` | `course_meeting_requirements` | `courseMeetingRequirements` | |
| `TimeSlot` | `time_slots` | `timeSlots` | |
| `TeachingAssignment` | `teaching_assignments` | `teachingAssignments` | |
| `TeachingAssignmentGroup` | `teaching_assignment_groups` | `teachingAssignmentGroups` | members embedded. |
| — (dropped) | `teaching_assignment_group_members` | — | now `teachingAssignmentGroups[].members`. |
| `ClassSchedule` | `class_schedules` | `classSchedules` | **+ `roomId`** (new). |
| `ClassSession` | `class_sessions` | `classSessions` | unique `(scheduleId, sessionDate)`. |
| `Attendance` | `attendance` | `attendance` | unique `(sessionId, studentId)`. |
| `GenerationSession` | `generation_sessions` | `generationSessions` | |
| `TimetableLobby` | `timetable_lobbies` | `timetableLobbies` | members embedded. |
| `TimetableLobbyMember` | `timetable_lobby_members` | — | now `timetableLobbies[].members`. |
| `RefreshToken` | `refresh_tokens` | — | not ported: sessions are stateless httpOnly JWTs (`lib/session.ts`). |
| `ResultBatch` | `result_batches` | `resultBatches` | |
| `ExamResultDocument` | `exam_result_documents` | `examResultDocuments` | |
| `ExamType` | `exam_types` | `examTypes` | |
| — (new) | — | **`rooms`** | see §3. |
| — (new, in-memory in Java) | — | `timetableLocks` | `TimetableEditLockService` was in-memory; persisted so it survives reloads. |
| — (new, in-memory in Java) | — | `generationSnapshots` | `GenerationSnapshot` was in-memory; optional persistence of snapshot metadata. |

---

## 3. NEW: `rooms`

Requested attributes: `room_id`, `room_number`, `room_type` (CLASS | LAB | THEATRE), `building`
(MAIN | NEW), `capacity`.

```js
// rooms
{
  _id: 'room-MAIN-M101',      // room_id — seeded rows use room-<building>-<roomNumber>;
                              //     API-created rows get a uuid. Uniqueness comes from
                              //     the { building, roomNumber } index, not from _id.
  roomNumber: 'M101',         // room_number
  roomType: 'CLASS',          // room_type: 'CLASS' | 'LAB' | 'THEATRE'
  building: 'MAIN',           // building:  'MAIN'  | 'NEW'
  capacity: 60,               // number of students the room seats
  isActive: true,             // false = structurally present but not schedulable
  createdAt: Date,
  updatedAt: Date,
}
```

### Constraints

| Rule | Enforcement |
|---|---|
| `roomNumber` non-empty, unique within a `building` | unique index `{ building: 1, roomNumber: 1 }`; create/update returns **409** on clash |
| `roomType` ∈ `{ CLASS, LAB, THEATRE }` | validated in `lib/rooms.ts` |
| `building` ∈ `{ MAIN, NEW }` | validated in `lib/rooms.ts` |
| `capacity` integer > 0 | validated in `lib/rooms.ts` (also ≥ 1, ≤ 1000) |
| Cannot delete a room referenced by a schedule | `DELETE /api/rooms/[roomId]` returns **409** while `classSchedules` reference it; deactivate (`isActive: false`) instead |

### Indexes

```js
rooms: { building: 1, roomNumber: 1 } unique
rooms: { roomType: 1, building: 1, capacity: 1 }   // candidate lookup during generation
rooms: { isActive: 1 }
```

### Seeding

`scripts/seed.mjs` seeds the approved 37-room inventory:

| Building | Type | Rooms | Capacity |
|---|---|---|---|
| MAIN | CLASS | `M101`–`M105`, `M201`–`M209`, `M304`, `M307` | 60 |
| MAIN | LAB | `M106`–`M109` | 50 |
| NEW | CLASS | `N101`–`N106`, `N201`–`N203`, `N301`–`N306` | 60 |
| NEW | THEATRE | `T101`–`T102` | 120 |

### NEW: `sectionRooms`

One exclusive home classroom per `(semesterId, sectionId)`. Non-combined
lectures for a section are placed in this room, so a section is never scattered
across several classrooms.

```js
// sectionRooms
{
  _id: 'section-room-semester-8-section-A', // section-room-<semesterId>-<sectionId>
  semesterId: 'semester-8',
  semesterNo: 8,
  sectionId: 'section-A',
  sectionName: 'A',
  roomId: 'room-MAIN-M208',   // ref rooms (must be an active CLASS room)
  roomNumber: 'M208',         // denormalised for display
  building: 'MAIN',           // denormalised; must match the semester building
  capacity: 60,               // denormalised
  createdAt: Date,
  updatedAt: Date,
}
```

| Rule | Enforcement |
|---|---|
| Semester 1–4 → NEW building; 5–8 → MAIN building | `PUT /api/section-rooms` rejects a room in the wrong building |
| Home room must be an active `CLASS` room | `PUT /api/section-rooms` rejects `LAB`/`THEATRE`, inactive and missing rooms |
| A room can be the home room of only one section | `PUT` returns **409** when another `sectionRooms` row already uses the room |
| Missing overrides | `GET /api/section-rooms` merges explicit rows with a deterministic default mapping (`lib/section-rooms.ts`) and marks each row `CONFIGURED`, `DEFAULT` or `MISSING` (no classroom left, or the configured room was deleted) |
| Persistence | `node --experimental-transform-types --env-file=.env.local scripts/seed-section-rooms.ts` seeds defaults with `$setOnInsert`; existing overrides are never overwritten |

Indexes:

```js
sectionRooms: { roomId: 1 }   // conflict lookup for PUT
```

`GET /api/section-rooms` is readable by any authenticated role. `PUT
/api/section-rooms` is admin-only. The generation worker reads the mapping
through `lib/generation/room-allocation-service.ts`; if the collection is empty
it derives the same deterministic mapping in memory without writing.

---

## 4. `classSchedules` — adding `room_id`

```js
// classSchedules
{
  _id: string,                  // scheduleId
  generationId: string,         // ref generationSessions
  termId: string,               // NEW: denormalised from generation (see note)
  teachingAssignmentId: string | null,
  teachingGroupId: string | null,
  dayOfWeek: 1..5,              // 1 = Monday
  startSlotId: string,          // ref timeSlots
  endSlotId: string,            // ref timeSlots
  scheduleStatus: 'PENDING' | 'CONFIRMED' | 'CANCELLED',
  scheduleType: 'COURSE' | 'LMS' | 'ASSIGNMENT' | 'BREAK',
  meetingType: 'LECTURE' | 'LAB' | null,

  // NEW — room allocation
  roomId: string | null,        // ref rooms

  // denormalised for the schedule grids (avoids joins the JPA version needed)
  courseCode: string,
  courseName: string,
  sectionName: string,
  sections: string[],           // all sections for a combined class
  staffName: string,
  staffNames: string[],
  semesterNo: number,
  startPeriodNo: number,
  endPeriodNo: number,
  roomNumber: string | null,    // snapshot of rooms.roomNumber
  building: 'MAIN' | 'NEW' | null,

  createdAt: Date,
}
```

**Why `termId` is denormalised:** in the JPA version every schedule query had to join
`generation → term` (`findByTermIdWithDetails`). The admin grid already calls
`/api/schedules?termId=…`, which becomes a single indexed query instead of a `$lookup`.

### Indexes

```js
classSchedules: { generationId: 1 }
classSchedules: { termId: 1, dayOfWeek: 1 }
classSchedules: { roomId: 1, dayOfWeek: 1 }          // room double-booking checks
classSchedules: { teachingAssignmentId: 1 }
classSchedules: { teachingGroupId: 1 }
```

### Room allocation rules (new behaviour)

Room assignment is **automatic during generation**; admins may override the
section home-room mapping afterwards. The allocator is deterministic and never
silently scatters a section: when the policy cannot be satisfied it returns a
machine-readable issue and generation fails with that reason.

1. **Non-combined lecture → the section's home room.** A lecture with exactly
   one section is placed in that `(semesterId, sectionId)` home classroom from
   `sectionRooms`. Example: Semester 8 / Section A → `M208` for every
   non-combined Semester 8 / Section A lecture. A missing mapping, a room that
   is not an active `CLASS` room, the wrong building, insufficient capacity, or
   an occupied home room is an issue — the allocator does not fall back to a
   different classroom for that row.
2. **Combined class → a theatre.** Any non-lab session shared by two or more
   sections (`A+B`, `A+B+C`, `A+B+CT`, …) uses `T101`/`T102`, regardless of
   cohort size. A combined session is one physical delivery, so every member
   section sees the same theatre. Every weekly session of the same combined
   group prefers the same theatre.
3. **Laboratory → any of the four laboratories.** A `LAB` session uses
   `M106`–`M109` only. No laboratory is owned by a department, faculty or unit;
   any lab course may use any of the four labs. The same free lab is preferred
   for all weekly sessions of a course, and the allocator falls back to another
   free lab when it is occupied rather than failing generation.
4. **Capacity is enforced when known.** A room must seat the whole delivery:
   one section for a single-section lecture, the sum of member sections for a
   combined class. If the headcount is unavailable the row is stored as
   `capacityStatus: 'UNKNOWN'`; a headcount is never invented.
5. **No double-booking.** A room cannot host two overlapping sessions on the
   same day. Overlap is a slot-range intersection using
   `timeSlots.displayOrder`. The check runs across every non-`CANCELLED`
   schedule of the term, not just the active generation.
6. **Building policy.** Semesters 1–4 use NEW-building classrooms; semesters
   5–8 use MAIN-building classrooms. Theatres are in NEW; labs are in MAIN.
7. **Determinism.** Allocation order is stable (combined groups, then labs,
   then single-section lectures; group key, day, period, course, sections), so
   allocating the same input twice yields identical rooms.

The validator (`validateRoomAllocation`) reports `LAB_IN_CLASSROOM`,
`CLASSROOM_WRONG_BUILDING`, `CAPACITY_EXCEEDED`, `ROOM_DOUBLE_BOOKED`,
`MISSING_ROOM`, `ROOM_TYPE_NOT_ALLOCATABLE`, `NOT_SECTION_HOME_ROOM`,
`COMBINED_NOT_IN_THEATRE` and `HOME_ROOM_WRONG_BUILDING`.

Manual editing keeps the same validation: `PUT /api/schedules/[scheduleId]` (or
the swap endpoints) must re-check type + capacity + double-booking and report
conflicts the way `LecturerConflictResponse` / `SwapScheduleResponse.conflicts`
already do.

---

## 5. Document shapes (academic / timetable)

Only fields that matter for behaviour are listed; see `scripts/seed.mjs` for the seeded
values.

```js
// users            unique: email
{ _id, email, passwordHash, roleName: 'SYSTEM_ADMIN'|'STAFF'|'STUDENT', isActive,
  failedLoginAttempts, accountLockedUntil, registrationStatus, lastLogin, createdAt, updatedAt }

// staff            unique: staffNo
{ _id, userId, staffNo, staffName, phoneNo, batchYear, address, unitId, unitName,
  joinedAt, leftDate, positions: string[], createdAt, updatedAt }

// students         unique: rollNo
{ _id, userId, rollNo, studentName, phoneNo, address, batchYear,
  majorId, majorCode, semesterId, semesterNo, sectionId, sectionName, termId,
  createdAt, updatedAt }

// courses          unique: courseCode
{ _id, unitId, unitCode, courseId?, courseCode, courseName, creditUnit,
  majorId, majorCode, semesterId, semesterNo, isRequired, displayOrder, createdAt, updatedAt }

// courseMeetingRequirements     (one row per course + meetingType)
{ _id, courseId, courseCode, meetingType: 'LECTURE'|'LAB', sessionsPerWeek, periodsPerSession }

// timeSlots
{ _id, periodNo, startTime: 'HH:mm:ss', endTime: 'HH:mm:ss', displayOrder }

// academicTerms                  unique: (termId implied by _id)
{ _id, academicYear, startDate: 'YYYY-MM-DD', endDate: 'YYYY-MM-DD',
  status: 'ACTIVE'|'UPCOMING'|'INACTIVE', examTypeId: null|'exam-type-midterm'|'exam-type-final' }

// teachingAssignments           unique: (termId, courseId, sectionId)
{ _id, courseId, courseCode, courseName, staffId, staffNo, sectionId, sectionName,
  termId, assignmentStatus: 'PENDING'|'ACTIVE'|'COMPLETED'|'CANCELLED',
  assignedAt, assignedByStaffId,
  rolledFromTermId?, rolledFromAssignmentId? }   // set only on rollover copies

// teachingAssignmentGroups      members embedded (was a join table)
{ _id, termId, courseId, courseCode, courseName, semesterNo, groupName, createdAt,
  members: [ { assignmentId, staffId, staffNo, staffName, sectionId, sectionName } ],
  rolledFromTermId?, rolledFromGroupId? }        // set only on rollover copies

// classSchedules                see §4

// classSessions                 unique: (scheduleId, sessionDate)
{ _id, scheduleId, termId, sessionDate: 'YYYY-MM-DD',
  sessionStatus: 'SCHEDULED'|'ONGOING'|'COMPLETED'|'CANCELLED', startedAt, endedAt }

// attendance                    unique: (sessionId, studentId)
{ _id, sessionId, scheduleId, studentId, termId,
  attendanceStatus: 'PRESENT'|'ABSENT', remark, markedAt, markedByStaffId,
  attendanceStartSlotId, attendanceEndSlotId }

// generationSessions
{ _id, termId, generatedByStaffId, status: 'PENDING'|'GENERATING'|'COMPLETED'|'FAILED'|'PUBLISHED',
  startedAt, publishedAt, finishedAt, createdAt,
  scope: { '<semesterId>': ['<sectionId>', …] },   // was scopeJson (string)
  failureReport: string | null }

// timetableLobbies              members embedded (was a join table)
{ _id, termId, leaderStaffId, status: 'OPEN'|'GENERATING'|'COMPLETED'|'CANCELLED',
  generationId, createdAt,
  members: [ { memberId, staffId, staffNo, staffName, unitName, invitedAt, joinedAt } ] }

// timetableLocks                (was in-memory TTL map)
{ _id, generationId, staffId, staffName, acquiredAt, expiresAt }

// examTypes / resultBatches / examResultDocuments
{ _id, examTypeName }
{ _id, termId, examTypeId, semesterId, uploadedByStaffId,
  status: 'UPLOADED'|'PROCESSING'|'COMPLETED'|'FAILED'|'PUBLISHED',
  totalFiles, createdAt }
{ _id, batchId, studentId, storagePath, fileName,
  releaseStatus: 'PENDING'|'RELEASED'|'BLOCKED', createdAt }
```

---

## 6. Enum reference (exact Java names)

| Enum | Values |
|---|---|
| `RegistrationStatus` | `PENDING`, `APPROVED`, `REJECTED` |
| `TermStatus` | `ACTIVE`, `INACTIVE`, `COMPLETED` (the Mongo clone adds `UPCOMING` for the next academic year) |
| `AssignmentStatus` | `PENDING`, `ACTIVE`, `COMPLETED`, `CANCELLED` |
| `AttendanceStatus` | `PRESENT`, `ABSENT` |
| `BatchStatus` | `UPLOADED`, `PROCESSING`, `COMPLETED`, `FAILED`, `PUBLISHED` |
| `ScheduleStatus` | `PENDING`, `CONFIRMED`, `CANCELLED` |
| `ScheduleType` | `COURSE`, `LMS`, `ASSIGNMENT`, `BREAK` |
| `SessionStatus` | `SCHEDULED`, `ONGOING`, `COMPLETED`, `CANCELLED` |
| `GenerationStatus` | `PENDING`, `GENERATING`, `COMPLETED`, `FAILED`, `PUBLISHED` |
| `LobbyStatus` | `OPEN`, `GENERATING`, `COMPLETED`, `CANCELLED` |
| `ReleaseStatus` | `PENDING`, `RELEASED`, `BLOCKED` |
| `MeetingType` | `LECTURE`, `LAB` |
| **`RoomType`** (new) | `CLASS`, `LAB` |
| **`Building`** (new) | `MAIN`, `NEW` |

⚠️ Mismatch to fix in `components/shared/api.ts`: the client types
`AssignmentStatus = 'ACTIVE' | 'INACTIVE' | 'COMPLETED'`, but Java uses
`PENDING | ACTIVE | COMPLETED | CANCELLED`. Align the client with the table above when the
teaching-assignment endpoints are implemented.

---

## 7. Porting map (Java → Next.js)

| Java | New location |
|---|---|
| `controller/*Controller` | `app/api/**/route.ts` (one folder per controller prefix) |
| `service/*Service` | `lib/<domain>.ts` server modules |
| `repository/*Repository` | Mongo queries inside the `lib/` module (no separate layer) |
| `dto/request/*`, `dto/response/*` | TypeScript types in `components/shared/api.ts` (already done) |
| `security/*` (JWT filter, `SecurityConfig`) | `lib/session.ts` + `getSessionIdentity()` per route (done) |
| `exception/GlobalExceptionHandler` | `lib/route-helpers.ts` helpers + per-route status codes |
| `TimetableRealtimeController` (SSE) | Socket.IO rooms `generation:<id>` / `lobby:<id>` via `lib/timetable-realtime.ts` (socket auth already implemented in `server.mjs`) |
| `config/DataInitializer`, `DevDataInitializer` | `scripts/seed.mjs` (done) |
| `config/DatabaseKeepAlive` | not needed (local Mongo, no serverless suspension) |
| `service/TimetableGenerationService` (4,693 lines) | `lib/timetable/generator.ts` (+ helpers) — **the main port** |
| `service/GenerationSnapshot` (315) | `lib/timetable/snapshot.ts` (plain JS structures + `Map`) |
| `service/ClassScheduleService` (1,123) | `lib/timetable/schedule.ts` |
| `service/TimetableEditLockService` | `lib/timetable/lock.ts` (backed by `timetableLocks`) |
| `service/RollCallService` (617), `AttendanceService`, `AttendanceCalculationService`, `StudentRollCallService` | `lib/attendance.ts` |
| `service/ExcelImportService`, `OrganizationalUnitResolver` | `scripts/` import route handlers + `lib/import.ts` (needs an xlsx parser; `xlsx` is already a dependency) |
| `service/StorageService` | `lib/storage.ts` (done — local disk + `/api/files/[...path]`) |

---

## 8. Phased plan

| Phase | Content | Status |
|---|---|---|
| **0** | This design doc; `rooms` collection + CRUD; `roomId` on the schedule contract | **done** |
| **1** | Remaining academic CRUD endpoints the UI already calls: `courses`, `time-slots`, `meeting-requirements`, `teaching-assignments`, `teaching-groups`, `exam-types`, `schedules` (+`/published`), `generations` (`manage`, `scope`, CRUD) | **done** (this step) |
| **2** | `classSessions` batch create/delete, `attendance`, `rollcall` (my-schedule, sessions, students, history) | not started |
| **3** | **Timetable generation engine** — port `TimetableGenerationService` + `GenerationSnapshot`: per-semester partitions, conflict grid, capacity pre-checks, candidate scoring, weekday balance, combined classes, electives, `require`/avoid days; then add room allocation per §4 | not started |
| **4** | `timetable-lobbies` + Socket.IO realtime events + edit lock + `drag`/`swap`/`swap-cell` | not started |
| **5** | `exam-results` batches/documents, Excel import (students/staff) | not started |
| **6** | Delete `D:\UniConnect\UniConnectProductionServer` (Java) once phases 1–5 replace every endpoint it provided | not started |

### Endpoint checklist (from `components/shared/api.ts`)

The client already calls all of these; anything missing returns 404 today.
`[x]` = implemented (Phase 0/1), `[ ]` = pending (Phase 2+).

```
[x] GET/POST   /api/courses                    PUT/DELETE /api/courses/[courseId]
[x] GET        /api/time-slots
[x] GET/POST   /api/meeting-requirements       PUT/DELETE /api/meeting-requirements/[requirementId]
[x] GET/POST   /api/teaching-assignments       DELETE     /api/teaching-assignments/[assignmentId]
[x] GET/POST   /api/teaching-groups            DELETE     /api/teaching-groups/[groupId]
[x] POST       /api/teaching-groups/[groupId]/members
[x] GET/POST   /api/schedules                  GET /api/schedules/published   DELETE /api/schedules/[scheduleId]
[x] GET        /api/exam-types
[x] GET        /api/generations                GET /api/generations/manage   GET /api/generations/scope
[x] GET/DELETE /api/generations/[generationId] POST /api/generations
[ ] POST       /api/generations/[generationId]/generate
[ ] POST       /api/generations/[generationId]/snapshot/prepare    GET .../snapshot
[ ] POST       /api/generations/[generationId]/publish|cancel|edit
[ ] GET        /api/generations/[generationId]/schedules
[ ] POST       /api/generations/[generationId]/drag|swap|swap-cell
[ ] GET/POST   /api/generations/[generationId]/lock   POST .../lock/heartbeat|release
[ ] GET/POST   /api/timetable-lobbies          GET /api/timetable-lobbies/[lobbyId]
[ ] POST       /api/timetable-lobbies/[lobbyId]/join|invite|cancel|generate
[ ] POST       /api/attendance/[sessionId]/mark   PUT/DELETE /api/attendance/[attendanceId]
[ ] GET        /api/rollcall/my-schedule|history|students   POST /api/rollcall/sessions
[ ] POST       /api/rollcall/sessions/[sessionId]
[ ] POST       /api/students/import            POST /api/staff/import
[x] GET/POST   /api/rooms                      GET/PUT/DELETE /api/rooms/[roomId]
```

#### Phase 1 implementation notes

- **Shared helpers.** `lib/curriculum.ts` (course/meeting-requirement/time-slot/exam-type/
  assignment/group DTOs, `parseCourseInput`, `requireHodOrAdmin`/`currentHod`) and
  `lib/timetable.ts` (schedule/generation DTOs, `generationScope`, slot-time loading,
  `sectionCohortSize`, `findScheduleConflicts`). Route handlers never re-implement the
  entity-graph joins — they call these.
- **Authorization ordering.** Every write guards with `requireHodOrAdmin` **before** loading
  the target resource where the Spring service did (notably `POST /api/schedules`, which calls
  `requireHod()` first) so a non-HOD caller gets `403`, not a resource-existence `404`.
  `POST /api/courses` (like Spring `@Valid`) validates the body before the guard.
- **Visibility.** `GET /api/generations` and `GET /api/schedules?termId=` show drafts only to
  admins/active HODs; everyone else sees the term's latest `PUBLISHED` generation only.
  `/api/generations/manage` derives `isHod`/`canManage` server-side (never from the client).
- **Contract fix.** `AssignmentStatus` in `components/shared/api.ts` now matches the stored
  Java enum (`PENDING | ACTIVE | COMPLETED | CANCELLED`), replacing the stale
  `ACTIVE | INACTIVE | COMPLETED`.
- **`classSchedules` denormalisation.** Besides `sectionName`/`sections` and
  `staffName`/`staffNames`, rows also carry `sectionIds`/`staffIds` and `termId` so
  `?sectionId=`/`?staffId=`/`?termId=` filters are single-collection queries. Room columns
  (`roomId`/`roomNumber`/`building`/`roomType`) are optional for drafts.
- **Rooms UI.** `components/shared/RoomsSection.tsx` (shared; re-exported from
  `components/admin/sections.tsx`), reachable at `/admin/rooms` and `/lecturer/rooms`
  (admin = full CRUD, others read-only). New `DoorOpen` Sidebar icon.
