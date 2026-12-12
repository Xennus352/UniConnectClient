import 'server-only';
import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { ensureV2Indexes, v2Collection, v2SharedReadOnlyCollection } from '@/lib/timetable-v2/db';
import { validateTeachingAssignmentInput } from '@/lib/timetable-v2/teaching-assignment';
import {
  isConfirmedPhysicsCourse,
  rationalToDecimal,
  reduceRational,
  resolvePhysicsComponentOwnership,
  resolveSeparateSectionOwnership,
} from '@/lib/timetable-v2/teaching-assignment-rules';
import {
  V2_COL,
  V2_SHARED_READONLY_COL,
  type V2AssignmentMode,
  type V2AssignmentSource,
  type V2CourseMeetingRequirement,
  type V2LecturerWorkloadCredit,
  type V2MeetingType,
  type V2TeachingAssignment,
} from '@/lib/timetable-v2/types';

export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const semesterId = new URL(request.url).searchParams.get('semesterId');
  const filter: Record<string, unknown> = {};
  if (semesterId) filter.semesterId = semesterId;

  const rows = await v2Collection<V2TeachingAssignment>(V2_COL.teachingAssignments)
    .find(filter)
    .sort({ semesterNo: 1, courseCode: 1, sectionName: 1 })
    .toArray();
  return NextResponse.json(rows);
}

/**
 * Create or upsert V2 Teaching Assignments supporting Phase 2.3 rules:
 * - Rule A: COMBINED_CO_TEACHING (balanced rational workload share)
 * - Rule B: SECTION_OWNERSHIP (explicit per-section) & AUTO_DISTRIBUTED (deterministic Rule B)
 * - Rule C: COMPONENT_OWNERSHIP (Physics LECTURE / PRACTICAL)
 * - Backward-compatible with flat { courseId, semesterId, sectionIds, staffIds } payloads.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ message: 'Invalid JSON body' }, { status: 400 });

  const courseId = String(body.courseId ?? '').trim();
  const semesterId = String(body.semesterId ?? '').trim();
  const requestedMode = body.assignmentMode
    ? (String(body.assignmentMode).trim().toUpperCase() as V2AssignmentMode)
    : undefined;
  const autoDistribute = Boolean(body.autoDistribute);

  const sectionIds = Array.isArray(body.sectionIds)
    ? [...new Set(body.sectionIds.map((s) => String(s).trim()).filter(Boolean))]
    : body.sectionId
      ? [String(body.sectionId).trim()]
      : [];

  // Optional explicit sectionId -> staffId[] mapping
  const rawSectionMappings =
    body.sectionMappings && typeof body.sectionMappings === 'object'
      ? (body.sectionMappings as Record<string, unknown>)
      : null;

  // Optional Physics componentAssignments: { LECTURE: staffId[], PRACTICAL: staffId[] }
  const rawComponentAssignments =
    body.componentAssignments && typeof body.componentAssignments === 'object'
      ? (body.componentAssignments as Record<string, unknown>)
      : null;

  const flatStaffIds = Array.isArray(body.staffIds)
    ? [...new Set(body.staffIds.map((s) => String(s).trim()).filter(Boolean))]
    : [];

  // Collect all referenced staffIds & sectionIds for a single batched DB lookup
  const allSectionIds = new Set<string>(sectionIds);
  if (rawSectionMappings) {
    for (const sid of Object.keys(rawSectionMappings)) {
      if (sid.trim()) allSectionIds.add(sid.trim());
    }
  }
  const allStaffIds = new Set<string>(flatStaffIds);
  if (rawSectionMappings) {
    for (const val of Object.values(rawSectionMappings)) {
      if (Array.isArray(val)) val.forEach((id) => { if (String(id).trim()) allStaffIds.add(String(id).trim()); });
    }
  }
  if (rawComponentAssignments) {
    for (const val of Object.values(rawComponentAssignments)) {
      if (Array.isArray(val)) val.forEach((id) => { if (String(id).trim()) allStaffIds.add(String(id).trim()); });
    }
  }

  if (!courseId || !semesterId || allSectionIds.size === 0 || allStaffIds.size === 0) {
    return NextResponse.json(
      { message: 'courseId, semesterId, at least one section, and at least one lecturer are required' },
      { status: 400 },
    );
  }

  const [course, semester, sectionDocs, staffDocs, courseCmrs] = await Promise.all([
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.courses).findOne({ _id: courseId as never }),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.semesters).findOne({ _id: semesterId as never }),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sections)
      .find({ _id: { $in: [...allSectionIds] as never[] } })
      .toArray(),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.staff)
      .find({ _id: { $in: [...allStaffIds] as never[] } })
      .toArray(),
    v2Collection<V2CourseMeetingRequirement>(V2_COL.cmr)
      .find({ semesterId, courseId })
      .toArray(),
  ]);

  if (!course) return NextResponse.json({ message: 'Course not found' }, { status: 404 });
  if (!semester) return NextResponse.json({ message: 'Semester not found' }, { status: 404 });

  const courseCode = String(course.courseCode ?? '');
  const courseName = String(course.courseName ?? '');
  const semesterNo = Number(semester.semesterNo ?? 0);

  const secById = new Map(sectionDocs.map((s) => [String(s._id), String(s.sectionName ?? s._id)]));
  const secIdByName = new Map(sectionDocs.map((s) => [String(s.sectionName ?? '').toUpperCase(), String(s._id)]));
  const stById = new Map(staffDocs.map((s) => [String(s._id), String(s.staffName ?? s._id)]));

  // Verify every requested section exists in catalog
  for (const sid of allSectionIds) {
    if (!secById.has(sid)) {
      return NextResponse.json({ message: `Unknown section ID "${sid}"` }, { status: 400 });
    }
  }

  const totalCmrPeriods =
    courseCmrs.reduce((sum, c) => sum + c.totalWeeklyPeriods, 0) || 4;
  const lectureCmrPeriods =
    courseCmrs.find((c) => c.meetingType === 'LECTURE')?.totalWeeklyPeriods ?? 2;
  const practicalCmrPeriods =
    courseCmrs.find((c) => c.meetingType === 'PRACTICAL')?.totalWeeklyPeriods ?? 2;

  const col = v2Collection<V2TeachingAssignment>(V2_COL.teachingAssignments);
  const nowIso = new Date().toISOString();
  const saved: V2TeachingAssignment[] = [];

  // Build per-section payloads according to requested Phase 2.3 mode
  const targetSectionIds = sectionIds.length > 0 ? sectionIds : [...allSectionIds];
  const targetSectionNames = targetSectionIds.map((id) => secById.get(id) ?? id);

  // Case 1: Physics Component Ownership (Rule C)
  if (requestedMode === 'COMPONENT_OWNERSHIP' || rawComponentAssignments) {
    const lecIds = Array.isArray(rawComponentAssignments?.LECTURE)
      ? [...new Set(rawComponentAssignments.LECTURE.map((x) => String(x).trim()).filter(Boolean))]
      : [];
    const pracIds = Array.isArray(rawComponentAssignments?.PRACTICAL)
      ? [...new Set(rawComponentAssignments.PRACTICAL.map((x) => String(x).trim()).filter(Boolean))]
      : [];

    const physRes = resolvePhysicsComponentOwnership({
      courseId,
      courseCode,
      lecturePeriods: lectureCmrPeriods,
      practicalPeriods: practicalCmrPeriods,
      sections: targetSectionNames,
      lecturers: flatStaffIds.map((id) => ({ staffId: id, staffName: stById.get(id) ?? id })),
      explicitLectureOwner:
        lecIds[0] ? { staffId: lecIds[0], staffName: stById.get(lecIds[0]) ?? lecIds[0] } : null,
      explicitPracticalOwner:
        pracIds[0] ? { staffId: pracIds[0], staffName: stById.get(pracIds[0]) ?? pracIds[0] } : null,
      source: rawComponentAssignments ? 'UI_EXPLICIT' : 'UI_AUTO',
    });

    if (!physRes.ok || !physRes.lectureOwner || !physRes.practicalOwner) {
      return NextResponse.json(
        { message: physRes.issues[0]?.message ?? 'Invalid Physics component assignment', issues: physRes.issues },
        { status: 400 },
      );
    }

    const compMap: Partial<Record<V2MeetingType, { staffIds: string[]; staffNames: string[] }>> = {
      LECTURE: { staffIds: [physRes.lectureOwner.staffId], staffNames: [physRes.lectureOwner.staffName] },
      PRACTICAL: { staffIds: [physRes.practicalOwner.staffId], staffNames: [physRes.practicalOwner.staffName] },
    };
    const unionIds = [...new Set([physRes.lectureOwner.staffId, physRes.practicalOwner.staffId])].sort();
    const unionNames = unionIds.map((id) => stById.get(id) ?? id);

    for (const sectionId of targetSectionIds) {
      const sectionName = secById.get(sectionId) ?? sectionId;
      const existing = await col.findOne({ semesterId, courseId, sectionId });
      const patch = {
        staffIds: unionIds,
        staffNames: unionNames,
        assignmentMode: 'COMPONENT_OWNERSHIP' as const,
        source: physRes.source,
        componentAssignments: compMap,
        workloadCredits: physRes.workloadCredits,
        updatedAt: nowIso,
      };
      if (existing) {
        await col.updateOne({ _id: existing._id }, { $set: patch });
        saved.push({ ...existing, ...patch });
      } else {
        const doc: V2TeachingAssignment = {
          _id: `v2ta-${crypto.randomUUID()}`,
          courseId,
          courseCode,
          courseName,
          semesterId,
          semesterNo,
          sectionId,
          sectionName,
          ...patch,
          createdAt: nowIso,
        };
        await col.insertOne(doc);
        saved.push(doc);
      }
    }
    return NextResponse.json(saved, { status: 201 });
  }

  // Case 2: Explicit per-section mapping OR deterministic Rule B auto-distribution
  const resolvedPerSection = new Map<
    string,
    {
      staffIds: string[];
      staffNames: string[];
      mode: V2AssignmentMode;
      source: V2AssignmentSource;
      credits: V2LecturerWorkloadCredit[];
    }
  >();

  if (rawSectionMappings) {
    const explicitByName: Record<string, Array<{ staffId: string; staffName: string }>> = {};
    for (const [sid, val] of Object.entries(rawSectionMappings)) {
      const sName = secById.get(sid) ?? sid;
      const ids = Array.isArray(val)
        ? [...new Set(val.map((x) => String(x).trim()).filter(Boolean))]
        : [];
      if (ids.length > 0) {
        explicitByName[sName] = ids.map((id) => ({ staffId: id, staffName: stById.get(id) ?? id }));
      }
    }
    const secRes = resolveSeparateSectionOwnership({
      sections: targetSectionNames,
      periodsPerSection: totalCmrPeriods,
      explicitSectionMap: explicitByName,
      source: 'UI_EXPLICIT',
    });
    if (!secRes.ok) {
      return NextResponse.json(
        { message: secRes.issues[0]?.message ?? 'Invalid section mapping', issues: secRes.issues },
        { status: 400 },
      );
    }
    for (const [sName, owners] of Object.entries(secRes.sectionOwners)) {
      const sid = secIdByName.get(sName.toUpperCase());
      if (!sid) continue;
      const sIds = owners.map((o) => o.staffId).sort();
      const sNames = sIds.map((id) => stById.get(id) ?? id);
      resolvedPerSection.set(sid, {
        staffIds: sIds,
        staffNames: sNames,
        mode: 'SECTION_OWNERSHIP',
        source: 'UI_EXPLICIT',
        credits: secRes.workloadCredits.filter((c) => c.sectionScope.includes(sName)),
      });
    }
  } else if (autoDistribute || requestedMode === 'AUTO_DISTRIBUTED') {
    const secRes = resolveSeparateSectionOwnership({
      sections: targetSectionNames,
      periodsPerSection: totalCmrPeriods,
      unprefixedLecturers: flatStaffIds.map((id) => ({ staffId: id, staffName: stById.get(id) ?? id })),
      source: 'UI_AUTO',
    });
    if (!secRes.ok) {
      return NextResponse.json(
        { message: secRes.issues[0]?.message ?? 'Cannot auto-distribute lecturers', issues: secRes.issues },
        { status: 400 },
      );
    }
    for (const [sName, owners] of Object.entries(secRes.sectionOwners)) {
      const sid = secIdByName.get(sName.toUpperCase());
      if (!sid) continue;
      const sIds = owners.map((o) => o.staffId).sort();
      const sNames = sIds.map((id) => stById.get(id) ?? id);
      resolvedPerSection.set(sid, {
        staffIds: sIds,
        staffNames: sNames,
        mode: 'AUTO_DISTRIBUTED',
        source: 'UI_AUTO',
        credits: secRes.workloadCredits.filter((c) => c.sectionScope.includes(sName)),
      });
    }
  } else {
    // Backward-compatible flat assignment across selected sections
    const sortedStaffIds = [...flatStaffIds].sort();
    const staffNames = sortedStaffIds.map((id) => stById.get(id) ?? id);
    const mode: V2AssignmentMode =
      requestedMode ??
      (isConfirmedPhysicsCourse(courseId, courseCode) ? 'COMPONENT_OWNERSHIP' : 'SECTION_OWNERSHIP');
    const wp = reduceRational(totalCmrPeriods, sortedStaffIds.length);
    const share = reduceRational(1, sortedStaffIds.length);
    for (const sid of targetSectionIds) {
      const sName = secById.get(sid) ?? sid;
      resolvedPerSection.set(sid, {
        staffIds: sortedStaffIds,
        staffNames,
        mode,
        source: 'UI_EXPLICIT',
        credits: sortedStaffIds.map((id, idx) => ({
          staffId: id,
          staffName: staffNames[idx],
          sectionScope: [sName],
          componentScope: ['LECTURE'],
          responsibilityShare: share,
          workloadPeriods: wp,
          workloadDecimal: rationalToDecimal(wp),
        })),
      });
    }
  }

  for (const [sectionId, entry] of resolvedPerSection.entries()) {
    const sectionName = secById.get(sectionId) ?? sectionId;
    const issues = validateTeachingAssignmentInput({
      courseId,
      courseCode,
      semesterId,
      semesterNo,
      sectionId,
      sectionName,
      staffIds: entry.staffIds,
    });
    if (issues.length > 0) {
      return NextResponse.json({ message: issues[0].message, issues }, { status: 400 });
    }

    const existing = await col.findOne({ semesterId, courseId, sectionId });
    const patch = {
      staffIds: entry.staffIds,
      staffNames: entry.staffNames,
      assignmentMode: entry.mode,
      source: entry.source,
      workloadCredits: entry.credits,
      updatedAt: nowIso,
    };
    if (existing) {
      await col.updateOne({ _id: existing._id }, { $set: patch });
      saved.push({ ...existing, ...patch });
    } else {
      const doc: V2TeachingAssignment = {
        _id: `v2ta-${crypto.randomUUID()}`,
        courseId,
        courseCode,
        courseName,
        semesterId,
        semesterNo,
        sectionId,
        sectionName,
        ...patch,
        createdAt: nowIso,
      };
      await col.insertOne(doc);
      saved.push(doc);
    }
  }

  return NextResponse.json(saved.length === 1 ? saved[0] : saved, { status: 201 });
}
