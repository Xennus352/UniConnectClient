# Manual UI checklist — `uniconnect_clone`

Scope: manual browser checks for the migrated clone. **No browser automation was available or run**;
this document is a checklist, not a UI test report. Route/API checks are covered by
`scripts/tests/e2e-clone.test.mjs` and `scripts/tests/clone-integration.test.mjs`.

Target: **`uniconnect_clone` only**. Never point these steps at the live `uniconnect` database.

## Safety rules

- Do not run migration, import or seed scripts. Do not run the timetable repair with `--apply`;
  its dry run is read-only.
- Do not edit `.env.local`, Docker configuration, or production data.
- Do not print or paste `MONGODB_URI`, passwords, session tokens, or connection strings.
- This pass is read-only. Do not submit create/edit/delete/save/publish actions on migrated records.
- Logging in updates `users.lastLogin` / `updatedAt` by design. If strict read-only is required,
  use a disposable copy for the login checks or skip the login step. Never log in against production.

## 1. Startup and clone-target verification

- [ ] Confirm `.env.local` names the clone: `MONGODB_DB=uniconnect_clone`, and the URI database
      path is `/uniconnect_clone`. Do not print the URI.
- [ ] Start MongoDB (`npm run db:up`) and the app (`npm run dev`). Open `http://localhost:3000`.
- [ ] If `npm run dev` fails with `Next.js inferred your workspace root` / `Turbopack build failed`,
      stop and fix the workspace root configuration first. Do not continue UI validation on a
      server that did not boot.
- [ ] Run the read-only baseline:
      `node --env-file=.env.local scripts/tests/clone-integration.test.mjs`
      Expected: first line `Connected to uniconnect_clone`; summary **31 passed, 0 failed, 0 skipped**.
- [ ] Confirm the clone counts shown by that suite: 312 users, 43 staff, 256 students, 68 courses,
      319 teaching assignments, 1,380 class schedules, 10 class sessions, 149 attendance records.
- [ ] Confirm the app is not using the live database: the clone has 312 users; live `uniconnect`
      has 271. Do not change either.

## 2. Login and logout

- [ ] Admin: `nyiminyan0099@gmail.com` / `@dmin123` → success toast → `/admin`.
- [ ] Lecturer: `yeyintaung@gmail.com` / `ucstgo@2026` (STF042, correctly linked) → `/lecturer`.
- [ ] Student: `kyawkyaw100@gmail.com` / `ucstgo@2026` → `/student`.
- [ ] Student affairs: `kohtet@gmail.com` / `ucstgo@2026` → `/student-affair`.
- [ ] Wrong password → error toast, stays on `/`, no session cookie created.
- [ ] Logout from the sidebar → returns to `/`; reopening a protected path redirects to `/`.
- [ ] Known clone exception: `dawmya@gmail.com` authenticates, but `/api/staff/me` returns 404
      because the clone links staff `STF001` to `user-STF001` while the user is `user-STFSTF001`.
      Use `yeyintaung@gmail.com` for full staff-profile checks. Do not relink data.

## 3. Role landing and navigation

- [ ] Admin (`/admin`): Dashboard, Feed, Messages, Activity, Notifications; Academic (Exam Results,
      Roll Call, Timetable, Rooms); University (Events, Announcements, Lost & Found);
      Administrative (Student Affairs, Finance, Administrative); User Management; System
      (Moderation, My Profile, Settings).
- [ ] Lecturer (`/lecturer`): Feed, Messages, Activity, Notifications; Academic (Students, Courses,
      Lecturers, Roll Call, Timetable, Timetable Generation, Rooms); University; System.
- [ ] Student (`/student`): Feed, Messages, Activity, Notifications; Academic (Timetable,
      Exam Results, Roll Call); University; System.
- [ ] Student affairs (`/student-affair`): Dashboard, Feed, Messages, Activity, Notifications;
      Exam Results; Students, Events, Announcements, Lost & Found; Moderation; My Profile, Settings.
- [ ] Cross-role URL check: a signed-in student opening `/admin` sees the loading state and is
      redirected to `/`; the admin UI is not rendered. Repeat for lecturer/student paths.
- [ ] API policy check (browser devtools or the route tests): `/api/sessions` as a student → 403;
      no cookie → 401. `/api/users` as a student → 200 without `passwordHash`; no cookie → 401.

## 4. Profiles

- [ ] Each role → My Profile. Expect name, email, role and initials to match the session.
- [ ] Student profile: roll number, major, semester, section and academic year render.
- [ ] Staff profile (use STF042): staff number, unit/positions and phone render.
- [ ] Admin profile: account identity renders; no password hash is displayed.
- [ ] Settings → Profile tab loads the same data. Do not save changes during this read-only pass.

## 5. Courses

- [ ] Lecturer → Courses. Expect the unit course list, subject/required/elective counts, search and
      semester filter.
- [ ] HOD account sees **Add course**; a non-HOD lecturer sees the read-only notice and no write
      controls.
- [ ] Open the add/edit dialog and verify fields and validation, then cancel. Do not create, update
      or delete a course during this pass.
- [ ] Known clone baseline: 68 courses exist. DL courses (`E-1101`, `E-1201`, `E-2101`, `E-2201`,
      `E-4101`, `M-1101`, `M-1201`) exist without `unitCode`; this is expected per D2.

## 6. Teaching assignments

- [ ] Lecturer → Timetable Generation. Select the active term and open an existing generation
      workspace.
- [ ] In the workspace, open the **Sections to combine** / teaching-group controls. Expect the
      selected course's teaching assignments for that term to be listed.
- [ ] If the term has no assignments, the UI shows `No teaching assignments found for this term`;
      verify the term selector before treating this as a failure.
- [ ] Known clone baseline: 319 teaching assignments (212 Neon + 14 seeded + others). Do not create
      or delete a teaching group during this pass.
- [ ] There is no standalone admin teaching-assignment page; this is verified through the timetable
      generation workspace and the read-only API count.

## 7. Timetable

- [ ] Student → Timetable. Expect the weekly grid, active-term indicator, and the course-information panel.
      **Currently blocked:** the student page calls `/api/students` and
      `/api/students/{studentId}/schedules`, but those route handlers are not present in this app
      (only `/api/students/me` and `/api/students/register` exist). This is separate from the
      `termId` data issue and must be fixed before this check can pass.
- [ ] Admin → Timetable. Expect the active-term indicator, semester/section filters, cohort groups and course-information panel.
- [ ] Lecturer → Timetable. Expect the lecturer's weekly published schedule.
- [ ] Lecturer → Timetable Generation / Edit. Expect the generation hub, workspace grid, lock
      indicator and history tab. Do not drag/drop, generate or publish during this pass.
- [x] Repaired after approval: all 1,380 `classSchedules` now have `termId: term-active`, and the
      1,279 COURSE schedules have the derived display fields (`courseCode`, `courseName`,
      `sectionName`/`sections`, `staffName`/`staffNames`, `semesterNo`). The 101 non-COURSE
      schedules have a term but no invented course. All 39 `generationSessions` now use
      `term-active`.
- [ ] Root cause (recorded for audit): the legacy P5 executors
      (`scripts/migration/execute.mjs`, `scripts/migration/execute-p5.mjs`) inserted the schedules
      with ids and enum fields only. `generationSessions` also kept the source term UUID
      `efc68a91-5818-41aa-b4fb-893e240ea0ed` instead of the target `term-active`. The
      reconciliation planner (`reconcile.mjs` → `planClassSchedules`) already does the correct
      derivation, but it was not the executor used for this clone.
- [ ] Mapping evidence: the clone has exactly one `academicTerms` document (`term-active`, AY2026,
      ACTIVE); all 39 `generationSessions` shared that one source term UUID; all 1,380 schedules
      resolve through those generations; all 319 `teachingAssignments` already use `term-active`.
      D1 and `reconcile.mjs` map the source term to `term-active`. The source database was not
      re-read (`NEON_DATABASE_URL` is not configured); the proof is target records plus the existing
      crosswalk. No term was guessed.
- [x] Repair record: `scripts/migration/repair-timetable-term.mjs` dry-run reported 0 errors and
      0 conflicts, then applied with `--apply --confirm-clone`: 39/39 `generationSessions` and
      1,380/1,380 `classSchedules` modified; verification shows 1,380/1,380 schedules on
      `term-active` and 39/39 generations on `term-active`. It refuses to run outside
      `uniconnect_clone`.
- [x] Verified route results (direct handlers, not a browser): Admin
      `/api/schedules?termId=term-active` returns 1,380 schedules; Lecturer
      `/api/schedules/published?termId=term-active` returns the 160 schedules of the single
      PUBLISHED generation. Admin shows all drafts plus the published generation because the route
      intentionally includes drafts for admins; records were not deduplicated or deleted.
- [x] Related P5 term fields repaired after approval: `scripts/migration/repair-timetable-term.mjs`
      `--apply --confirm-clone --include-related` applied 191 term updates on `uniconnect_clone`:
      10 `classSessions`, 149 `attendance`, 14 `teachingAssignmentGroups`, 18 `timetableLobbies`
      — all `termId` set to `term-active`. Verification: 10/10, 149/149, 14/14, 18/18 all on
      `term-active`, 0 non-target values remain. No other fields or collections modified.

## 8. Schedules

- [ ] In Admin/Lecturer Timetable, verify schedule cards show course code/name, section, staff,
      day, period range, room and schedule type.
- [ ] Verify the active-term indicator, semester/section filters and empty state (`No schedules published yet`) render without errors.
- [ ] In browser devtools, confirm `GET /api/schedules?termId=term-active` returns 1,380 schedules
      and that COURSE cards have non-empty course/section/staff fields. The published route returns
      160. This was verified through the route handlers; browser rendering was not run.
- [ ] Do not edit, swap, publish or delete a schedule during this read-only pass.

## 9. Sessions

- [ ] Sessions are not a standalone nav item. Admin → Roll Call → **Live**; the page should show
      the first available class session (`GET /api/sessions` returns 10 for an admin).
- [ ] Student/Lecturer Roll Call pages should load without a server error. An empty session list is
      acceptable when the clone has no session for that schedule/day.
- [ ] Verify `/api/sessions` policy: admin 200; student 403; no cookie 401.
- [ ] Do not create, end or delete a session during this pass.

## 10. Attendance

- [ ] Admin → Roll Call → Live; select a session and verify the roster loads with present/absent
      toggles and the attendance percentage.
- [ ] Lecturer → Roll Call; verify Today/Schedules tabs, course/day/date selectors and roster.
- [ ] Student → Roll Call; verify the attendance summary/history renders or shows the empty state.
- [ ] Do not click **Save Attendance** or edit an attendance row during this read-only pass.
- [ ] Known clone baseline: 149 attendance records. The E2E/integration suites verify they resolve
      to existing class sessions and students.

## 11. Exam pages

- [ ] Admin → Exam Results: verify Upload & Send, Result Batches and History tabs, exam-type and
      batch filters, and the empty/loaded states.
- [ ] Student affairs → Exam Results: same read-only tab/filter checks.
- [ ] Student → Exam Results: published results render grouped, or the empty state appears.
- [ ] Verify exam types include Final, Midterm, Quiz and Tutorial (Quiz/Tutorial are preserved
      Mongo-only records).
- [ ] Do not upload PDFs, create/publish/archive/delete a batch, or distribute results during this
      read-only pass.

## 12. Known clone data exceptions (do not treat as UI failures)

- [ ] `STF001` / `dawmya@gmail.com`: `users._id = user-STFSTF001`, `staff.userId = user-STF001`;
      no staff document links to the user, so `/api/staff/me` is 404. Use `STF042` for staff UI.
- [ ] Staff links for `STF000`, `STF001`, `STF002`, `STF011` are unresolved in the clone. Do not
      relink or edit these records.
- [x] `classSchedules.termId` and the display fields were repaired on the clone after approval
      (1,380 term references; 1,279 COURSE display-field completions). This is no longer a blocker.
      Related P5 fields remain unrepaired as noted in section 7.
- [ ] DL unit was not created (D2); DL courses/staff have absent `unitCode` / `unitName`.
- [ ] 19 orphaned users (no staff/student link) and Quiz/Tutorial exam types are preserved.
- [ ] Live `uniconnect` must remain at 271 users; clone must remain at 312.

## Validation snapshot (2026-10-26)

- E2E `scripts/tests/e2e-clone.test.mjs`: **31 passed, 0 failed, 0 skipped** (31 declared tests;
  includes 9 new student timetable route tests: authorized student access, cross-student denial,
  unauth 401, empty schedules, missing termId 400, staff access).
- Clone integration `scripts/tests/clone-integration.test.mjs`: **31 passed, 0 failed, 0 skipped**
  (31 declared tests).
- Migration/reconciliation suite: **306 passed, 0 failed, 0 skipped** (all suites green after
  fixing the stale section-CT expectation to match the now-APPROVED D8 decision).
- Timetable repair (approved, applied): 39/39 `generationSessions` and 1,380/1,380
  `classSchedules` updated on `uniconnect_clone`; verification shows 1,380/1,380 schedules and
  39/39 generations on `term-active`, 1,279 COURSE schedules with complete display fields,
  101 non-COURSE schedules term-only. Dry-run log:
  `D:\OpenCode\tmp\uniconnect-timetable-repair-dry-run.log`.
- Related timetable repair (approved, applied): `scripts/migration/repair-timetable-term.mjs`
  `--apply --confirm-clone --include-related` applied 191 term updates on `uniconnect_clone`:
  10 `classSessions` (10/10), 149 `attendance` (149/149), 14 `teachingAssignmentGroups` (14/14),
  18 `timetableLobbies` (18/18) — all `termId` set to `term-active`. Zero errors, zero conflicts,
  no other fields or collections modified. Dry-run preceded the apply and matched exactly.
- Route-handler verification after repair: Admin `/api/schedules?termId=term-active` returns
  **1,380** (1,279 COURSE schedules with display fields); Lecturer
  `/api/schedules/published?termId=term-active` returns **160**.
- HTTP smoke test (server on localhost:3000): `/api/students` (student: 200, 1 record; staff: 200,
  256 records; unauth: 401); `/api/students/[id]/schedules` (owner: 200; cross-student: 403;
  unauth: 401; missing termId: 400; staff: 200).
- Browser UI was not run (Next/Turbopack startup issue worked around with `webpack: true` in
  `server.mjs` for dev only; production behavior unchanged).
- No production/live database records and no production route code were changed. The only database
  writes were the approved clone-only timetable repairs (`uniconnect_clone`); live `uniconnect`
  remains at 271 users and 0 class schedules.

## Result recording

For each checked item record: pass / fail / blocked, the role and URL used, the expected result,
the actual result, and a screenshot or console/network excerpt if it failed. Do not record
credentials, cookies or connection strings.
