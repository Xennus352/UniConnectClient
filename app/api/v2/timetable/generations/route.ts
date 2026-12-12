import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { ensureV2Indexes, v2Collection, v2SharedReadOnlyCollection } from '@/lib/timetable-v2/db';
import {
  loadPreviousV2NoveltyHistory,
  persistV2GenerationFailure,
  persistV2GenerationSuccess,
  persistV2GlobalGenerationAtomic,
} from '@/lib/timetable-v2/persistence';
import { solveGlobalTimetableV2 } from '@/lib/timetable-v2/global-solver';
import { solveTimetableV2 } from '@/lib/timetable-v2/solver';
import {
  V2_COL,
  V2_SHARED_READONLY_COL,
  type V2CombinedClass,
  type V2CourseMeetingRequirement,
  type V2ElectiveBlock,
  type V2GenerationFailure,
  type V2GenerationMode,
  type V2GenerationSession,
  type V2GlobalSemesterInput,
  type V2RoomRef,
  type V2ScheduledSession,
  type V2SectionRoomRef,
  type V2TeachingAssignment,
} from '@/lib/timetable-v2/types';

export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const semesterId = new URL(request.url).searchParams.get('semesterId');
  const filter: Record<string, unknown> = { generationVersion: 'V2' };
  if (semesterId) filter.semesterId = semesterId;

  const [generations, failures] = await Promise.all([
    v2Collection<V2GenerationSession>(V2_COL.generationSessions)
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray(),
    v2Collection<V2GenerationFailure>(V2_COL.generationFailures)
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray(),
  ]);

  return NextResponse.json({ generations, failures });
}

/**
 * Generate Timetable V2 / Regenerate V2.
 * Strictly reads V2 configuration + shared READ-ONLY reference data,
 * compares novelty against V2 history ONLY, validates independently,
 * and persists strictly into V2 collections in `uniconnect_clone`.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ message: 'Invalid JSON body' }, { status: 400 });

  const semesterId = String(body.semesterId ?? '').trim();
  const academicYearId = String(body.academicYearId ?? '').trim();
  const isGlobalMode = body.mode === 'global' || Array.isArray(body.semesterIds);
  const isRegeneration = Boolean(body.isRegeneration);
  const parentGenerationId = body.parentGenerationId ? String(body.parentGenerationId).trim() : null;
  const requestedSeed =
    body.randomSeed !== undefined && body.randomSeed !== null && body.randomSeed !== ''
      ? Number(body.randomSeed)
      : undefined;

  // =========================================================================
  // PHASE 2.8 GLOBAL MULTI-SEMESTER GENERATION (OFFICIAL OR SIMULATION MODE)
  // =========================================================================
  if (isGlobalMode) {
    const rawSemIds = Array.isArray(body.semesterIds) ? body.semesterIds.map((x) => String(x).trim()).filter(Boolean) : [];
    const generationMode: V2GenerationMode =
      String(body.generationMode ?? 'OFFICIAL').toUpperCase() === 'SIMULATION' ? 'SIMULATION' : 'OFFICIAL';
    const hypotheticalExtraLabs =
      body.hypotheticalExtraLabs !== undefined && body.hypotheticalExtraLabs !== null
        ? Number(body.hypotheticalExtraLabs)
        : 0;

    if (rawSemIds.length === 0 || !academicYearId) {
      return NextResponse.json(
        { message: 'semesterIds (non-empty array) and academicYearId are required for global generation' },
        { status: 400 },
      );
    }

    const [semDocs, termDoc, allCmrs, allCcs, allEbs, allTas, roomDocs, sectionRoomDocs] = await Promise.all([
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.semesters)
        .find({ _id: { $in: rawSemIds as never[] } })
        .toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.academicTerms).findOne({ _id: academicYearId as never }),
      v2Collection<V2CourseMeetingRequirement>(V2_COL.cmr).find({ semesterId: { $in: rawSemIds } }).toArray(),
      v2Collection<V2CombinedClass>(V2_COL.combinedClasses).find({ semesterId: { $in: rawSemIds } }).toArray(),
      v2Collection<V2ElectiveBlock>(V2_COL.electiveBlocks).find({ semesterId: { $in: rawSemIds }, status: 'active' }).toArray(),
      v2Collection<V2TeachingAssignment>(V2_COL.teachingAssignments).find({ semesterId: { $in: rawSemIds } }).toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.rooms).find({}).toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sectionRooms).find({}).toArray(),
    ]);

    const academicYearLabel = String(termDoc?.termName ?? termDoc?.academicYear ?? academicYearId);
    const officialRooms: V2RoomRef[] = roomDocs.map((r) => ({
      _id: String(r._id),
      roomNumber: String(r.roomNumber ?? ''),
      roomType: String(r.roomType ?? 'CLASS') as V2RoomRef['roomType'],
      building: String(r.building ?? 'MAIN') as V2RoomRef['building'],
      capacity: Number(r.capacity ?? 60),
      isActive: r.isActive !== false,
    }));
    const sectionRooms: V2SectionRoomRef[] = sectionRoomDocs.map((sr) => ({
      semesterId: String(sr.semesterId ?? ''),
      sectionId: String(sr.sectionId ?? ''),
      roomId: String(sr.roomId ?? ''),
    }));

    const histories = await Promise.all(
      rawSemIds.map((sid) =>
        generationMode === 'SIMULATION' ? Promise.resolve([]) : loadPreviousV2NoveltyHistory(sid, academicYearId),
      ),
    );
    const semInputs: V2GlobalSemesterInput[] = semDocs.map((doc) => {
      const sid = String(doc._id);
      const histIdx = rawSemIds.indexOf(sid);
      return {
        semesterId: sid,
        semesterNo: Number(doc.semesterNo ?? 0),
        cmrs: allCmrs.filter((c) => c.semesterId === sid),
        combinedClasses: allCcs.filter((c) => c.semesterId === sid),
        electiveBlocks: allEbs.filter((e) => e.semesterId === sid),
        teachingAssignments: allTas.filter((t) => t.semesterId === sid),
        previousV2History: histIdx >= 0 ? histories[histIdx] : [],
      };
    });

    const globalResult = solveGlobalTimetableV2({
      semesters: semInputs,
      officialRooms,
      sectionRooms,
      mode: generationMode,
      hypotheticalExtraLabs,
      includeResidualActivities: true,
      randomSeed: requestedSeed,
    });

    if (!globalResult.ok) {
      return NextResponse.json(
        {
          ...globalResult,
          generationVersion: 'V2',
          requestMode: 'global',
        },
        { status: 422 },
      );
    }

    // SIMULATION mode: NEVER mutates official DB collections; returns in-memory SIMULATION_ONLY result
    if (globalResult.simulationOnly) {
      return NextResponse.json(
        {
          ...globalResult,
          generationVersion: 'V2',
          requestMode: 'global',
          persisted: false,
        },
        { status: 200 },
      );
    }

    // OFFICIAL mode: Atomic persistence across ALL selected semesters (rolls back completely on any error)
    const persistedSessions = await persistV2GlobalGenerationAtomic(
      globalResult.semesters.map((s) => ({
        generationId: s.generationId,
        semesterId: s.semesterId,
        semesterNo: s.semesterNo,
        academicYearId,
        academicYearLabel,
        randomSeed: s.randomSeed,
        structuralIdentity: s.structuralIdentity,
        structuralEntries: s.structuralEntries,
        noveltyScore: s.noveltyScore,
        isRegeneration,
        parentGenerationId,
        sessions: s.sessions,
        validationReport: s.validationReport,
        distributionSummary: s.distributionSummary,
        createdBy: identity.email,
      })),
      { simulationOnly: false },
    );

    return NextResponse.json(
      {
        ...globalResult,
        generationVersion: 'V2',
        requestMode: 'global',
        persisted: true,
        generations: persistedSessions,
      },
      { status: 201 },
    );
  }

  if (!semesterId || !academicYearId) {
    return NextResponse.json({ message: 'semesterId and academicYearId are required' }, { status: 400 });
  }

  const [semesterDoc, termDoc, cmrs, combinedClasses, electiveBlocks, teachingAssignments, roomDocs, sectionRoomDocs, previousHistory] =
    await Promise.all([
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.semesters).findOne({ _id: semesterId as never }),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.academicTerms).findOne({ _id: academicYearId as never }),
      v2Collection<V2CourseMeetingRequirement>(V2_COL.cmr).find({ semesterId }).toArray(),
      v2Collection<V2CombinedClass>(V2_COL.combinedClasses).find({ semesterId }).toArray(),
      v2Collection<V2ElectiveBlock>(V2_COL.electiveBlocks).find({ semesterId, status: 'active' }).toArray(),
      v2Collection<V2TeachingAssignment>(V2_COL.teachingAssignments).find({ semesterId }).toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.rooms).find({}).toArray(),
      v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sectionRooms).find({}).toArray(),
      loadPreviousV2NoveltyHistory(semesterId, academicYearId),
    ]);

  if (!semesterDoc) {
    return NextResponse.json({ message: 'Semester not found' }, { status: 404 });
  }

  const semesterNo = Number(semesterDoc.semesterNo ?? 0);
  const academicYearLabel = String(termDoc?.termName ?? termDoc?.academicYear ?? academicYearId);

  const rooms: V2RoomRef[] = roomDocs.map((r) => ({
    _id: String(r._id),
    roomNumber: String(r.roomNumber ?? ''),
    roomType: String(r.roomType ?? 'CLASS') as V2RoomRef['roomType'],
    building: String(r.building ?? 'MAIN') as V2RoomRef['building'],
    capacity: Number(r.capacity ?? 60),
    isActive: r.isActive !== false,
  }));

  const sectionRooms: V2SectionRoomRef[] = sectionRoomDocs.map((sr) => ({
    semesterId: String(sr.semesterId ?? ''),
    sectionId: String(sr.sectionId ?? ''),
    roomId: String(sr.roomId ?? ''),
  }));

  // Single-semester mode preserves standalone per-semester generation compatibility by default;
  // callers may opt in via `enforceCrossSemester: true` (and `mode: 'global'` ALWAYS enforces full cross-semester conflicts).
  const enforceCrossSemester = Boolean(body.enforceCrossSemester);
  let externalSessions: V2ScheduledSession[] = [];
  if (enforceCrossSemester) {
    const otherSemGens = await v2Collection<V2GenerationSession>(V2_COL.generationSessions)
      .find({
        generationVersion: 'V2',
        academicYearId,
        semesterId: { $ne: semesterId },
      })
      .sort({ createdAt: -1 })
      .toArray();
    const latestGenIdByOtherSem = new Map<string, string>();
    for (const g of otherSemGens) {
      if (!latestGenIdByOtherSem.has(g.semesterId)) {
        latestGenIdByOtherSem.set(g.semesterId, g.generationId);
      }
    }
    const otherGenIds = [...latestGenIdByOtherSem.values()];
    if (otherGenIds.length > 0) {
      externalSessions = (
        await v2Collection<V2ScheduledSession>(V2_COL.generatedSchedules)
          .find({ generationId: { $in: otherGenIds } })
          .toArray()
      ).filter((s) => s.activityKind !== 'LMS' && s.activityKind !== 'ASSIGNMENT');
    }
  }

  const solveResult = solveTimetableV2({
    semesterId,
    semesterNo,
    cmrs,
    combinedClasses,
    electiveBlocks,
    teachingAssignments,
    rooms,
    sectionRooms,
    previousV2History: previousHistory,
    externalSessions,
    includeResidualActivities: true,
    randomSeed: requestedSeed,
  });

  if (!solveResult.ok) {
    const failure = await persistV2GenerationFailure({
      generationId: solveResult.generationId,
      semesterId,
      academicYearId,
      randomSeed: solveResult.randomSeed,
      outcome: solveResult.outcome,
      reasonCode: solveResult.reasonCode,
      message: solveResult.message,
      issues: solveResult.issues,
      diagnostics: solveResult.diagnostics,
      createdBy: identity.email,
    });
    return NextResponse.json(
      {
        ok: false,
        outcome: solveResult.outcome,
        generationVersion: 'V2',
        failure,
        message: solveResult.message,
        issues: solveResult.issues,
        diagnostics: solveResult.diagnostics,
      },
      { status: 422 },
    );
  }

  const session = await persistV2GenerationSuccess({
    generationId: solveResult.generationId,
    semesterId,
    semesterNo,
    academicYearId,
    academicYearLabel,
    randomSeed: solveResult.randomSeed,
    structuralIdentity: solveResult.structuralIdentity,
    structuralEntries: solveResult.structuralEntries,
    noveltyScore: solveResult.noveltyScore,
    isRegeneration,
    parentGenerationId,
    sessions: solveResult.sessions,
    validationReport: solveResult.validationReport,
    distributionSummary: solveResult.distributionSummary,
    createdBy: identity.email,
  });

  return NextResponse.json(
    {
      ok: true,
      generationVersion: 'V2',
      generation: session,
      schedules: solveResult.sessions,
      academicSessions: solveResult.academicSessions ?? solveResult.sessions,
      residualSessions: solveResult.residualSessions ?? [],
      residualPlacement: solveResult.residualPlacement ?? null,
      validationReport: solveResult.validationReport,
      attemptsUsed: solveResult.attemptsUsed,
    },
    { status: 201 },
  );
}
