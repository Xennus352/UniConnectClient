# UniConnect (`uniconnect_clone`) — Docker Data Export & AI Integration Guide

This document describes the exported Docker MongoDB dataset (`docker_uniconnect_clone_data/`) currently used by the UniConnect Next.js + Socket.IO application (`UniConnectClient`), and provides exact instructions for another AI or engineer to restore, wire, and verify the data.

---

## 1. Export Bundle Location & Contents

All exported data lives in:

```text
UniConnectClient/docker_uniconnect_clone_data/
├── uniconnect_clone.archive.gz   # Official mongodump --gzip --archive (1.74 MB, includes BSON types + all indexes)
├── collections/                  # 64 per-collection Extended JSON (EJSON) files (26,666 total documents)
│   ├── academicTerms.json
│   ├── classSchedules.json
│   ├── courses.json
│   ├── rooms.json
│   ├── sectionRooms.json
│   ├── staff.json
│   ├── students.json
│   ├── users.json
│   ├── v2CombinedClasses.json
│   ├── v2CourseMeetingRequirements.json
│   ├── v2ElectiveBlocks.json
│   ├── v2GeneratedSchedules.json
│   ├── v2GenerationSessions.json
│   ├── v2TeachingAssignments.json
│   └── ... (all 64 collections)
├── indexes.json                  # Custom MongoDB index definitions for every collection
├── manifest.json                 # Machine-readable inventory (categories, doc counts, sample keys)
└── restore.mjs                   # Node.js EJSON restore script (supports full or --only= subset restore)
```

---

## 2. Docker MongoDB Setup

The repository ships `docker-compose.yml` running MongoDB 7 (`mongo:7`):

- **Container name:** `uniconnect-mongo`
- **Port:** `27017:27017`
- **Root credentials:** `uniconnect` / `uniconnect` (`authSource=admin`)
- **Named volume:** `uniconnect_mongo`

Start Docker MongoDB from `UniConnectClient/`:

```powershell
docker compose up -d
```

Verify container health:

```powershell
docker ps --filter "name=uniconnect-mongo"
```

---

## 3. How to Restore the Data (2 Options)

### Option A — Fastest: Official `mongorestore` Archive (Recommended)

Restores all 64 collections, exact BSON types, and all indexes in ~2 seconds.

**Restore into `uniconnect_clone` (default development/testing database):**

```powershell
docker cp .\docker_uniconnect_clone_data\uniconnect_clone.archive.gz uniconnect-mongo:/tmp/uniconnect_clone.archive.gz
docker exec uniconnect-mongo mongorestore --uri="mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin" --gzip --archive=/tmp/uniconnect_clone.archive.gz --drop
docker exec uniconnect-mongo rm -f /tmp/uniconnect_clone.archive.gz
```

**Restore into a different target DB name (e.g., `uniconnect` for production or `uniconnect_staging`):**

```powershell
docker cp .\docker_uniconnect_clone_data\uniconnect_clone.archive.gz uniconnect-mongo:/tmp/uniconnect_clone.archive.gz
docker exec uniconnect-mongo mongorestore --uri="mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin" --gzip --archive=/tmp/uniconnect_clone.archive.gz --nsFrom="uniconnect_clone.*" --nsTo="uniconnect_staging.*" --drop
docker exec uniconnect-mongo rm -f /tmp/uniconnect_clone.archive.gz
```

### Option B — Selective or Cross-Platform Restore via `restore.mjs` (EJSON)

Use this if you want to restore into MongoDB Atlas, a non-Docker MongoDB instance, or restore only a subset of collections (e.g., Timetable V2 collections only):

```powershell
# Full restore into uniconnect_clone
node --env-file=.env.local docker_uniconnect_clone_data/restore.mjs --target-db=uniconnect_clone --drop

# Restore ONLY Timetable V2 collections
node --env-file=.env.local docker_uniconnect_clone_data/restore.mjs --target-db=uniconnect_clone --drop --only=v2CourseMeetingRequirements,v2CombinedClasses,v2ElectiveBlocks,v2TeachingAssignments,v2GenerationSessions,v2GeneratedSchedules,v2NoveltyReservations,v2GenerationFailures
```

---

## 4. Environment Variables & Fail-Closed DB Guard

Create/verify `UniConnectClient/.env.local`:

```env
MONGODB_URI=mongodb://uniconnect:uniconnect@localhost:27017/uniconnect_clone?authSource=admin
MONGODB_DB=uniconnect_clone
SESSION_SECRET=change-me-to-a-long-random-string
UPLOAD_DIR=./uploads
GENERATION_WORKER_MODE=live
GENERATION_WORKER_ALLOWED_DBS=uniconnect_clone
```

> **Important (`lib/db-config.mjs` Fail-Closed Guard):**
> In non-production (`NODE_ENV !== 'production'`), `lib/db-config.mjs` **refuses to connect** if `MONGODB_DB` is missing or set to `uniconnect`.
> - For local development / staging / testing: set `MONGODB_DB=uniconnect_clone` (or any non-`uniconnect` name).
> - For production (`pnpm run build && pnpm run start` with `NODE_ENV=production`): `MONGODB_DB=uniconnect` is allowed.

---

## 5. Complete Collection Inventory (64 Collections · 26,666 Documents)

All collection names are centralized in:
- **Core & V1:** `lib/mongo.ts` (`export const COL = { ... }`)
- **Timetable V2:** `lib/timetable-v2/types.ts` (`export const V2_COL = { ... }`)

### 5.1 Core Identity, Organization & Academic Structure (Shared by V1, V2, and All Modules)

| Collection | Docs | Custom Indexes | Purpose & Key Identifiers |
|---|---:|---:|---|
| `roles` | 3 | 0 | `ADMIN`, `STAFF`, `STUDENT` |
| `users` | 345 | 1 | Login accounts (`_id`, `email`, `passwordHash`, `roleName`, `isActive`) |
| `organizationalUnits` | 10 | 1 | Departments / faculties (`unitCode`, `unitName`, `unitType`) |
| `positions` | 9 | 0 | Academic/admin positions (e.g., `HOD`, `Professor`, `Lecturer`) |
| `staff` | 75 | 1 | Staff profiles (`_id`, `userId`, `staffNo`, `staffName`, `unitId`, `positions[]`) |
| `staffPositionAssignments` | 60 | 0 | Active/historical staff-to-position mappings (`staffId`, `positionId`, `positionName`) |
| `academicTerms` | 5 | 0 | Academic years/terms (`_id`, `academicYear`, `status`: `ACTIVE`/`ARCHIVED`) |
| `majors` | 3 | 0 | Academic majors (`majorCode`, `majorName`, `unitId`) |
| `semesters` | 8 | 0 | Semesters 1–8 (`_id`, `semesterNo`) |
| `sections` | 4 | 0 | Sections `A`, `B`, `C`, `CT` (`_id`, `sectionName`) |
| `students` | 257 | 1 | Student records (`_id`, `userId`, `rollNo`, `studentName`, `semesterId`, `sectionId`, `majorId`, `termId`, `gender`) |
| `courses` | 69 | 1 | Course catalog (`_id`, `courseCode`, `courseName`, `semesterId`, `semesterNo`, `majorId`, `unitId`) |
| `timeSlots` | 6 | 0 | Daily periods P1–P6 (`_id`, `periodNo`, `startTime`, `endTime`, `displayOrder`). Lunch break sits between P3 (11:00–12:00) and P4 (13:00–14:00). |
| `rooms` | 39 | 3 | Classrooms & labs (`_id`, `roomNumber`, `roomType`: `CLASS`/`LAB`/`PRACTICAL_LAB`/`LANGUAGE_LAB`/`THEATRE`, `building`: `MAIN`/`NEW`, `capacity`) |
| `sectionRooms` | 30 | 1 | Homeroom assignments per `(semesterId, sectionId)` → `(roomId, roomNumber, building)` |

### 5.2 Timetable V2 Engine (Isolated `v2*` Collections)

> V2 reads shared master tables (`courses`, `sections`, `semesters`, `academicTerms`, `staff`, `rooms`, `sectionRooms`, `timeSlots`) **read-only**, and writes **only** to `v2*` collections unless an admin explicitly runs a global publish.

| Collection | Docs | Custom Indexes | Purpose & Key Identifiers |
|---|---:|---:|---|
| `v2CourseMeetingRequirements` | 39 | 1 | V2 CMRs (`courseId`, `semesterId`, `sectionId`, `meetingType`: `LECTURE`/`LAB`/`PRACTICAL`/`LISTENING`, `totalWeeklyPeriods`, `resolvedDistribution[]`, `flexibleDistribution`, `combinedEligible`, `roomTypeRequirement`) |
| `v2CombinedClasses` | 11 | 1 | Combined `LECTURE`-only classes (`courseId`, `semesterId`, `sectionIds[]`, `sectionNames[]`, `staffIds[]`, `staffNames[]`, `workloadCredits[]`) |
| `v2ElectiveBlocks` | 1 | 1 | Year 5 Elective Block (`blockCode`, `semesterId`, `sectionIds[]`, `alternatives[]`, `requiredPeriods`) |
| `v2TeachingAssignments` | 79 | 1 | Lecturer ownership (`courseId`, `semesterId`, `sectionId`, `staffIds[]`, `staffNames[]`, `assignmentMode`, `source`, `workloadCredits[]`) |
| `v2GenerationSessions` | 33 | 2 | Generated V2 timetable batches (`generationId`, `semesterId`, `semesterNo`, `academicYearId`, `status`, `structuralIdentity`, `noveltyScore`, `scheduleCount`, `validationReport`) |
| `v2GeneratedSchedules` | 1,344 | 1 | Placed V2 timetable cells (`generationId`, `courseId`, `semesterId`, `sectionIds[]`, `staffIds[]`, `meetingType`, `dayOfWeek`, `startPeriodNo`, `endPeriodNo`, `roomId`, `roomNumber`, `building`) |
| `v2NoveltyReservations` | 33 | 1 | Structural identity fingerprints to guarantee distinct timetables on regeneration |
| `v2GenerationFailures` | 16 | 1 | Diagnostic records of historical failed solver attempts (hidden from UI) |

### 5.3 Timetable V1 Engine (Authoritative Production Timetable)

| Collection | Docs | Custom Indexes | Purpose |
|---|---:|---:|---|
| `courseMeetingRequirements` | 93 | 0 | V1 CMRs (`courseId`, `meetingType`, `periodsPerSession`, `sessionsPerWeek`) |
| `teachingAssignments` | 215 | 0 | V1 lecturer-to-course-section assignments |
| `teachingAssignmentGroups` | 20 | 0 | V1 combined teaching groups |
| `generationSessions` | 154 | 4 | V1 generation session records (`status`: `PUBLISHED`/`DRAFT`/`FAILED`) |
| `generationJobs` | 157 | 4 | Background worker queue jobs (`scripts/generation-worker.ts`) |
| `generationSnapshots` | 69 | 1 | Pre-generation input snapshots |
| `generationEvents` | 278 | 0 | Cross-process progress events (SSE / Socket.IO bridge) |
| `generationAttemptTelemetry` | 129 | 0 | Solver timing & constraint telemetry |
| `classSchedules` | 22,307 | 7 | V1 generated & published timetable cells (referenced by Roll Call & Dashboards) |
| `noveltyReservations` | 69 | 2 | V1 novelty gate fingerprints |
| `noveltyScopeLocks` | 9 | 0 | Distributed scope locks for concurrent V1 generation |
| `timetableLobbies` | 35 | 2 | Collaborative timetable review lobbies |
| `timetableLobbyMembers` | 119 | 0 | Lobby membership records |
| `timetableLocks` | 0 | 2 | Optimistic drag-and-drop mutation locks |
| `scheduleAuditLogs` | 22 | 0 | Drag-and-drop swap/move audit trail |
| `scheduleMutationKeys` | 17 | 0 | Idempotency keys for drag-and-drop mutations |

### 5.4 Attendance (Roll Call), Exams, Social, Chat & Finance

| Category | Collections (Doc Counts) |
|---|---|
| **Attendance / Roll Call** | `classSessions` (13), `attendance` (149) |
| **Exams & Results** | `examTypes` (2), `examResultBatches` (1), `examResults` (5), `examResultDocuments` (0), `resultBatches` (0) |
| **Social & Campus** | `posts` (13), `postLikes` (81), `postComments` (10), `postShares` (0), `activities` (7), `activityLikes` (55), `activityComments` (5), `activityShares` (0), `events` (4), `eventRegistrations` (77) |
| **Chat & Messaging** | `conversations` (9), `chatMessages` (15), `messageReads` (18), `notifications` (7), `userPresence` (8) |
| **Finance & Preferences** | `financeRecords` (10), `userSettings` (4) |
| **System / Clone Guard** | `_migration_meta` (1) |

---

## 6. Key Foreign-Key Relationships & Domain Rules (For AI Integration)

When writing queries, migrations, or new features against this data, respect these invariants:

1. **String UUID `_id` Keys:** Most collections use string UUIDs (or legacy string IDs) for `_id`, NOT `ObjectId`. Always match `_id` as strings unless explicitly inspecting BSON types in `collections/*.json`.
2. **Time Slots & Lunch Break:**
   - `timeSlots` defines 6 periods: `P1` (09:00–10:00), `P2` (10:00–11:00), `P3` (11:00–12:00), **[Lunch 12:00–13:00]**, `P4` (13:00–14:00), `P5` (14:00–15:00), `P6` (15:00–16:00).
   - **V1-Compatible Computer LAB Rule (`lib/timetable-v2/constraints.ts`):** 2-period `LAB` sessions may use `P1–P2`, `P2–P3`, `P3–P4` (lunch-spanning), `P4–P5`, or `P5–P6` across Computer Labs (`MB-106`, `MB-107`, `MB-108`, `MB-109` — 15 blocks/room/week, 60 total slots). Non-LAB 2-period sessions (`LECTURE`, `PRACTICAL`, `LISTENING`) NEVER span lunch (`P3–P4` forbidden).
3. **Combined Classes (`v2CombinedClasses`):**
   - Strictly `LECTURE` only. Multiple sections (`sectionIds[]`) share **one** timetable session and **one** room (`THEATRE` / `CLASS`), and co-teaching lecturers (`staffIds[]`) split workload credits using exact rational fractions (`workloadCredits[]`) without multiplying weekly periods.
4. **CST-1154 Ownership Rule:**
   - Section A → `Dr. Nang Kham Soe`; Sections B & C → `Daw Nilar Soe`.
   - `A+B` or `A+C` parallel LAB overlap is allowed (distinct lecturers + separate lab rooms); `B+C` overlap is prohibited (same lecturer).
5. **Year 5 Elective Block (`v2ElectiveBlocks`):**
   - Elective alternatives are synchronized into the same time slots (rendered as a unified Elective card in UI) and are never double/triple-counted toward section weekly period limits.
6. **Roll Call & Combined Sections (`lib/attendance.ts`):**
   - `classSessions.scheduleId` joins to `classSchedules._id`.
   - When computing Roll Call History (`buildRollCallHistory`), students are filtered strictly to the schedule's participating `sectionIds[]` so combined-section classes do not leak students from non-participating sections.
7. **V1 Critical Files (Do Not Modify Without Approval):**
   - `app/admin/timetable-generation/page.tsx`
   - `lib/timetable/solver.ts`
   - `lib/generation/room-allocation.ts`
   - `lib/generation/novelty-gate.ts`
   - `lib/generation/persistence.ts`

---

## 7. Running & Verifying After Integration

From `UniConnectClient/` (PowerShell):

```powershell
# 1. Start Docker MongoDB
docker compose up -d

# 2. Install dependencies (pnpm)
$env:pnpm_config_verify_deps_before_run="false"
pnpm install

# 3. Run Timetable V2 unit tests (expected: 55/55 PASS)
pnpm exec tsx --test lib/timetable-v2/v2-phase1.test.ts lib/timetable-v2/v2-phase2.test.ts lib/timetable-v2/v2-phase2-2.test.ts lib/timetable-v2/v2-phase2-10.test.ts

# 4. Production build check
pnpm run build

# 5. Start Web + Socket.IO + Background Worker (binds 0.0.0.0:3000 for same-WiFi LAN access)
pnpm run dev
```

After startup, the console prints both:
- Local URL: `http://localhost:3000`
- Same-WiFi LAN URL: `http://<your-lan-ipv4>:3000`
