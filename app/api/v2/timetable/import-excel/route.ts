import 'server-only';
import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import {
  reconcileCatalogCourse,
  type CatalogCandidate,
  type CatalogCourseRef,
} from '@/lib/timetable-v2/catalog-reconciliation';
import { ensureV2Indexes, v2Collection, v2SharedReadOnlyCollection } from '@/lib/timetable-v2/db';
import { parseV2ExcelWorkbook } from '@/lib/timetable-v2/excel-import';
import {
  buildStaffDirectoryIndex,
  matchLecturerConservatively,
} from '@/lib/timetable-v2/lecturer-matching';
import {
  isConfirmedPhysicsCourse,
  resolveCombinedCoTeaching,
  reduceRational,
  rationalToDecimal,
} from '@/lib/timetable-v2/teaching-assignment-rules';
import {
  V2_COL,
  V2_SHARED_READONLY_COL,
  type V2CombinedClass,
  type V2CourseMeetingRequirement,
  type V2LecturerWorkloadCredit,
  type V2TeachingAssignment,
} from '@/lib/timetable-v2/types';

export async function POST(request: Request) {
  const tStart = performance.now();
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ message: 'Expected multipart/form-data with an Excel file' }, { status: 400 });
  }

  const file = formData.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json({ message: 'No Excel file uploaded' }, { status: 400 });
  }

  const mode = String(formData.get('mode') ?? 'preview').trim().toLowerCase();
  const conflictPolicy = String(formData.get('conflictPolicy') ?? 'skip').trim().toLowerCase();
  const allowPartial = String(formData.get('allowPartial') ?? 'false').trim().toLowerCase() === 'true';

  // Optional explicit administrator-approved course mappings: { "CST-2101": "course-E-2101", ... }
  const explicitMappings: Record<string, string> = {};
  const rawMappings = formData.get('courseMappings');
  if (typeof rawMappings === 'string' && rawMappings.trim()) {
    try {
      const parsedMap = JSON.parse(rawMappings) as Record<string, unknown>;
      if (parsedMap && typeof parsedMap === 'object') {
        for (const [k, v] of Object.entries(parsedMap)) {
          if (typeof v === 'string' && v.trim()) {
            explicitMappings[k.trim().toUpperCase()] = v.trim();
          }
        }
      }
    } catch {
      return NextResponse.json({ message: 'Invalid courseMappings JSON payload' }, { status: 400 });
    }
  }

  const buf = Buffer.from(await file.arrayBuffer());
  const parsed = parseV2ExcelWorkbook(buf);

  // Load shared READ-ONLY reference data once (no N+1 queries)
  const [courses, semesters, sections, staff, existingCmrs] = await Promise.all([
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.courses).find({}).toArray(),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.semesters).find({}).toArray(),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sections).find({}).toArray(),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.staff).find({}).toArray(),
    v2Collection<V2CourseMeetingRequirement>(V2_COL.cmr).find({}).toArray(),
  ]);

  const catalog: CatalogCourseRef[] = courses.map((c) => ({
    courseId: String(c._id),
    courseCode: String(c.courseCode ?? '').trim(),
    courseName: String(c.courseName ?? c.courseCode ?? ''),
    semesterNo: Number(c.semesterNo ?? 0),
    unitCode: String(c.unitCode ?? ''),
  }));

  const semByNo = new Map<number, { _id: string; semesterNo: number }>();
  for (const s of semesters) {
    const no = Number(s.semesterNo ?? 0);
    if (no > 0 && !semByNo.has(no)) semByNo.set(no, { _id: String(s._id), semesterNo: no });
  }
  const secByName = new Map(
    sections.map((s) => [String(s.sectionName ?? '').trim().toUpperCase(), { _id: String(s._id), sectionName: String(s.sectionName ?? '') }]),
  );

  const staffIndex = buildStaffDirectoryIndex(
    staff.map((st) => ({
      _id: String(st._id),
      staffName: String(st.staffName ?? ''),
      staffNo: String(st.staffNo ?? ''),
    })),
  );

  const existingCmrKeySet = new Set(
    existingCmrs.map((c) => `${c.semesterId}|${c.courseId}|${c.sectionId ?? ''}|${c.meetingType}`),
  );

  // Enrich aggregated CMRs with catalog reconciliation, conservative lecturer matching, and duplicate detection
  const dbWarnings: string[] = [...parsed.warnings];
  const appliedCourseMappings: Array<{
    sourceCode: string;
    sourceRows: number[];
    mappedCourseId: string;
    mappedCourseCode: string;
    mappedCourseName: string;
  }> = [];

  const resolvedAggs = parsed.aggregatedCmrs.map((agg) => {
    const errs = [...agg.errors];
    const semDoc = semByNo.get(agg.semesterNo);

    const catResult = reconcileCatalogCourse({
      sourceCode: agg.courseCode,
      semesterNo: agg.semesterNo,
      sourceRows: agg.sourceRows,
      catalog,
      explicitMappings,
    });

    let resolvedCourse: CatalogCourseRef | null = null;
    let catalogCandidates: CatalogCandidate[] = [];
    let mappedFromSourceCode: string | null = null;

    if (catResult.status === 'EXACT_MATCH') {
      resolvedCourse = catResult.course;
    } else if (catResult.status === 'EXPLICITLY_MAPPED') {
      resolvedCourse = catResult.course;
      mappedFromSourceCode = catResult.mappedFromSourceCode;
      appliedCourseMappings.push({
        sourceCode: catResult.mappedFromSourceCode,
        sourceRows: agg.sourceRows,
        mappedCourseId: catResult.course.courseId,
        mappedCourseCode: catResult.course.courseCode,
        mappedCourseName: catResult.course.courseName,
      });
    } else {
      catalogCandidates = catResult.candidates;
      errs.push({ code: catResult.code, message: catResult.message });
    }

    if (!semDoc) {
      errs.push({ code: 'UNKNOWN_SEMESTER', message: `Semester ${agg.semesterNo} not found` });
    }

    const resolvedSectionIds: string[] = [];
    const resolvedSectionNames: string[] = [];
    for (const secName of agg.applicableSections) {
      const secDoc = secByName.get(secName.toUpperCase());
      if (!secDoc) {
        errs.push({ code: 'UNKNOWN_SECTION', message: `Section "${secName}" not found` });
      } else {
        resolvedSectionIds.push(secDoc._id);
        resolvedSectionNames.push(secDoc.sectionName);
      }
    }

    const sectionIdForCmr = agg.sectionName
      ? (secByName.get(agg.sectionName.toUpperCase())?._id ?? null)
      : null;

    const existingConflict =
      resolvedCourse && semDoc
        ? existingCmrKeySet.has(`${semDoc._id}|${resolvedCourse.courseId}|${sectionIdForCmr ?? ''}|${agg.meetingType}`)
        : false;

    const resolvedStaffBySec: Record<string, Array<{ _id: string; staffName: string }>> = {};
    for (const [sec, names] of Object.entries(agg.lecturersBySection)) {
      const resolved: Array<{ _id: string; staffName: string }> = [];
      for (const n of names) {
        const hit = matchLecturerConservatively(n, staffIndex);
        if (hit.status === 'MATCHED') {
          if (!resolved.some((x) => x._id === hit.staff._id)) resolved.push(hit.staff);
        } else if (hit.status === 'AMBIGUOUS') {
          errs.push({ code: 'AMBIGUOUS_LECTURER', message: hit.message });
        } else {
          dbWarnings.push(`Course ${agg.courseCode} (${sec}): Lecturer "${n}" not matched in staff directory`);
        }
      }
      resolvedStaffBySec[sec] = resolved;
    }

    return {
      ...agg,
      sourceCourseCode: agg.courseCode,
      courseCode: resolvedCourse ? resolvedCourse.courseCode : agg.courseCode,
      courseId: resolvedCourse ? resolvedCourse.courseId : null,
      courseName: resolvedCourse ? resolvedCourse.courseName : agg.courseCode,
      mappedFromSourceCode,
      catalogCandidates,
      semesterId: semDoc ? semDoc._id : null,
      sectionIdForCmr,
      resolvedSectionIds,
      resolvedSectionNames,
      resolvedStaffBySec,
      existingConflict,
      errors: errs,
      status: errs.length === 0 ? ('VALID' as const) : ('ERROR' as const),
    };
  });

  const validAggCount = resolvedAggs.filter((a) => a.status === 'VALID').length;
  const invalidAggCount = resolvedAggs.filter((a) => a.status === 'ERROR').length;
  const hasAnyError = parsed.errorRowCount > 0 || invalidAggCount > 0;

  if (mode !== 'commit') {
    return NextResponse.json({
      mode: 'preview',
      generationVersion: 'V2',
      fileName: file.name,
      detectedFormat: parsed.detectedFormat,
      totalSheetRows: parsed.totalSheetRows,
      validRowCount: parsed.validRowCount,
      errorRowCount: parsed.errorRowCount,
      blankSeparatorCount: parsed.blankSeparatorCount,
      mergedPaddingCount: parsed.mergedPaddingCount,
      continuationRowCount: parsed.continuationRowCount,
      totalGhostCellsSuppressed: parsed.totalGhostCellsSuppressed,
      projectionMs: parsed.projectionMs,
      parseMs: parsed.parseMs,
      previewDurationMs: Number((performance.now() - tStart).toFixed(2)),
      validAggCount,
      invalidAggCount,
      hasAnyError,
      appliedCourseMappings,
      rows: parsed.rows,
      aggregatedCmrs: resolvedAggs,
      errors: parsed.errors,
      warnings: dbWarnings,
    });
  }

  // Commit mode: enforce all-or-nothing unless allowPartial=true is explicitly passed
  if (hasAnyError && !allowPartial) {
    return NextResponse.json(
      {
        message: `Import blocked (all-or-nothing): ${parsed.errorRowCount} invalid row(s) and ${invalidAggCount} invalid CMR aggregate(s). Fix errors or enable "Import valid rows only".`,
        errors: parsed.errors,
        invalidAggCount,
      },
      { status: 422 },
    );
  }

  const cmrCol = v2Collection<V2CourseMeetingRequirement>(V2_COL.cmr);
  const ccCol = v2Collection<V2CombinedClass>(V2_COL.combinedClasses);
  const taCol = v2Collection<V2TeachingAssignment>(V2_COL.teachingAssignments);
  const nowIso = new Date().toISOString();

  let cmrsCreated = 0;
  let cmrsUpdated = 0;
  let cmrsSkipped = 0;
  let combinedSaved = 0;
  let assignmentsSaved = 0;

  for (const agg of resolvedAggs) {
    if (agg.status !== 'VALID' || !agg.courseId || !agg.semesterId) continue;

    // 1. Save V2 CMR (never deletes existing CMRs)
    const existing = await cmrCol.findOne({
      semesterId: agg.semesterId,
      courseId: agg.courseId,
      sectionId: agg.sectionIdForCmr,
      meetingType: agg.meetingType,
    });

    const cmrDoc: V2CourseMeetingRequirement = {
      _id: existing?._id ?? `v2cmr-${crypto.randomUUID()}`,
      courseId: agg.courseId,
      courseCode: agg.courseCode,
      courseName: agg.courseName,
      semesterId: agg.semesterId,
      semesterNo: agg.semesterNo,
      sectionId: agg.sectionIdForCmr,
      sectionName: agg.sectionName,
      meetingType: agg.meetingType,
      totalWeeklyPeriods: agg.totalWeeklyPeriods,
      weeklySessionFrequency: agg.resolvedDistribution.reduce((s, d) => s + d.sessionsPerWeek, 0),
      periodsPerSession: null, // PPS/SPW are import inputs only; solver distributes flexibly from totalWeeklyPeriods
      resolvedDistribution: agg.resolvedDistribution,
      distributionSource: 'AUTO',
      flexibleDistribution: agg.meetingType !== 'LAB',
      importFormat: agg.importFormat,
      sourcePps: agg.sourcePps,
      sourceSpw: agg.sourceSpw,
      combinedEligible: agg.meetingType === 'LECTURE' ? agg.combined : false,
      roomTypeRequirement: agg.roomTypeRequirement,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    if (existing) {
      if (conflictPolicy === 'overwrite') {
        await cmrCol.updateOne({ _id: existing._id }, { $set: cmrDoc });
        cmrsUpdated++;
      } else {
        cmrsSkipped++;
      }
    } else {
      await cmrCol.insertOne(cmrDoc);
      cmrsCreated++;
    }

    // 2. Save V2 Combined Class (strictly LECTURE only, >= 2 sections, Rule A balanced workload credits)
    if (agg.combined && agg.meetingType === 'LECTURE' && agg.resolvedSectionIds.length >= 2) {
      const mergedStaff = new Map<string, string>();
      for (const list of Object.values(agg.resolvedStaffBySec)) {
        for (const st of list) mergedStaff.set(st._id, st.staffName);
      }
      if (mergedStaff.size > 0) {
        const staffIds = [...mergedStaff.keys()].sort();
        const staffNames = staffIds.map((id) => mergedStaff.get(id) ?? id);
        const coTeach = resolveCombinedCoTeaching({
          requiredPeriods: agg.totalWeeklyPeriods,
          sections: agg.resolvedSectionNames,
          lecturers: staffIds.map((id, idx) => ({ staffId: id, staffName: staffNames[idx] })),
          source: agg.assignmentSource ?? 'EXCEL_AUTO',
        });
        const existingCc = await ccCol.findOne({ semesterId: agg.semesterId, courseId: agg.courseId });
        const ccDoc: V2CombinedClass = {
          _id: existingCc?._id ?? `v2cc-${crypto.randomUUID()}`,
          courseId: agg.courseId,
          courseCode: agg.courseCode,
          courseName: agg.courseName,
          semesterId: agg.semesterId,
          semesterNo: agg.semesterNo,
          meetingType: 'LECTURE',
          sectionIds: agg.resolvedSectionIds,
          sectionNames: agg.resolvedSectionNames,
          staffIds,
          staffNames,
          groupName: `${agg.courseCode} (${agg.resolvedSectionNames.join('+')})`,
          assignmentMode: 'COMBINED_CO_TEACHING',
          source: agg.assignmentSource ?? 'EXCEL_AUTO',
          workloadCredits: coTeach.workloadCredits,
          createdAt: existingCc?.createdAt ?? nowIso,
          updatedAt: nowIso,
        };
        if (existingCc) {
          if (conflictPolicy === 'overwrite') {
            await ccCol.updateOne({ _id: existingCc._id }, { $set: ccDoc });
            combinedSaved++;
          }
        } else {
          await ccCol.insertOne(ccDoc);
          combinedSaved++;
        }
      }
    }

    // 3. Save V2 Teaching Assignments per section (Rules A, B, C, D — ZERO period duplication)
    const isPhysics = isConfirmedPhysicsCourse(agg.courseId, agg.courseCode);
    for (let i = 0; i < agg.resolvedSectionIds.length; i++) {
      const secId = agg.resolvedSectionIds[i];
      const secName = agg.resolvedSectionNames[i];
      const matched =
        agg.resolvedStaffBySec[secName.toUpperCase()] ??
        agg.resolvedStaffBySec['*'] ??
        [];
      if (matched.length === 0) continue;

      const staffIds = matched.map((s) => s._id).sort();
      const staffNames = staffIds.map((id) => matched.find((s) => s._id === id)?.staffName ?? id);

      const perLecturerWp = reduceRational(agg.totalWeeklyPeriods, staffIds.length);
      const perLecturerShare = reduceRational(1, staffIds.length);
      const sectionCredits: V2LecturerWorkloadCredit[] = staffIds.map((id, idx) => ({
        staffId: id,
        staffName: staffNames[idx],
        sectionScope: [secName],
        componentScope: [agg.meetingType],
        responsibilityShare: perLecturerShare,
        workloadPeriods: perLecturerWp,
        workloadDecimal: rationalToDecimal(perLecturerWp),
      }));

      const existingTa = await taCol.findOne({
        semesterId: agg.semesterId,
        courseId: agg.courseId,
        sectionId: secId,
      });

      if (existingTa) {
        // Never overwrite an existing explicit mapping with an automatic one unless conflictPolicy === 'overwrite'
        const isExistingExplicit =
          existingTa.source === 'EXCEL_EXPLICIT' || existingTa.source === 'UI_EXPLICIT';
        const isIncomingAuto =
          (agg.assignmentSource ?? 'EXCEL_AUTO') === 'EXCEL_AUTO';
        if (conflictPolicy === 'overwrite' && !(isExistingExplicit && isIncomingAuto && !isPhysics)) {
          if (isPhysics) {
            // Preserve both LECTURE and PRACTICAL component ownership on the same Physics section doc
            const nextComp = {
              ...(existingTa.componentAssignments ?? {}),
              [agg.meetingType]: { staffIds, staffNames },
            };
            const unionMap = new Map<string, string>();
            for (const entry of Object.values(nextComp)) {
              if (!entry) continue;
              entry.staffIds.forEach((id, idx) => unionMap.set(id, entry.staffNames[idx] ?? id));
            }
            const unionIds = [...unionMap.keys()].sort();
            const unionNames = unionIds.map((id) => unionMap.get(id) ?? id);
            await taCol.updateOne(
              { _id: existingTa._id },
              {
                $set: {
                  staffIds: unionIds,
                  staffNames: unionNames,
                  assignmentMode: 'COMPONENT_OWNERSHIP',
                  source: agg.assignmentSource ?? 'EXCEL_AUTO',
                  componentAssignments: nextComp,
                  updatedAt: nowIso,
                },
              },
            );
          } else {
            await taCol.updateOne(
              { _id: existingTa._id },
              {
                $set: {
                  staffIds,
                  staffNames,
                  assignmentMode: agg.assignmentMode ?? 'AUTO_DISTRIBUTED',
                  source: agg.assignmentSource ?? 'EXCEL_AUTO',
                  workloadCredits: sectionCredits,
                  updatedAt: nowIso,
                },
              },
            );
          }
          assignmentsSaved++;
        }
      } else {
        await taCol.insertOne({
          _id: `v2ta-${crypto.randomUUID()}`,
          courseId: agg.courseId,
          courseCode: agg.courseCode,
          courseName: agg.courseName,
          semesterId: agg.semesterId,
          semesterNo: agg.semesterNo,
          sectionId: secId,
          sectionName: secName,
          staffIds,
          staffNames,
          assignmentMode: isPhysics
            ? 'COMPONENT_OWNERSHIP'
            : (agg.assignmentMode ?? 'AUTO_DISTRIBUTED'),
          source: agg.assignmentSource ?? 'EXCEL_AUTO',
          ...(isPhysics
            ? { componentAssignments: { [agg.meetingType]: { staffIds, staffNames } } }
            : {}),
          workloadCredits: sectionCredits,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        assignmentsSaved++;
      }
    }
  }

  return NextResponse.json({
    mode: 'commit',
    generationVersion: 'V2',
    fileName: file.name,
    cmrsCreated,
    cmrsUpdated,
    cmrsSkipped,
    combinedSaved,
    assignmentsSaved,
    rejectedRowCount: parsed.errorRowCount,
    rejectedAggCount: invalidAggCount,
    totalGhostCellsSuppressed: parsed.totalGhostCellsSuppressed,
    projectionMs: parsed.projectionMs,
    parseMs: parsed.parseMs,
    appliedCourseMappings,
    warnings: dbWarnings,
  });
}
