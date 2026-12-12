"use strict";
// ============================================================================
// lib/timetable/solver.ts
//
// Pure, in-memory port of the Spring Boot timetable solver
// (TimetableGenerationService.java, D:\UniConnect\UniConnectProductionServer).
//
// NO database imports, NO I/O, NO server-only, no route/mutation code.
// Accepts in-memory input and returns a schedule result or a structured
// failure. Intended for synchronous, deterministic unit testing and for a
// future orchestration layer (Phase 2+) to call.
//
// Hard constraints (canPlace / validation): lecturer overlap, section
// overlap (semester-scoped), slot overlap, one session per course per day,
// consecutive periods (with P3-P4 lunch bridge fallback), elective co-location
// on identical windows, combined-group single-unit placement, capacity <= 30
// period-slots/section, course-semester code match, CS/CT separation,
// lecturer ownership, cancelled-assignment exclusion, combined-group all-or-none
// selection.
// Soft preferences (ordering only, never override hard): day-balance,
// consecutive-capacity preservation, 25% option perturbation, two bounded
// randomized restarts.
// ============================================================================
Object.defineProperty(exports, "__esModule", { value: true });
exports.SchedulingUnit = exports.ConflictGrid = void 0;
exports.extractCurriculumSemester = extractCurriculumSemester;
exports.validateSolverInput = validateSolverInput;
exports.consecutiveSlots = consecutiveSlots;
exports.solveTimetable = solveTimetable;
const DEFAULT_CONFIG = {
    generationMaxTimeMs: 120000,
    semesterMaxTimeMs: 60000,
    maxNodesPerAttempt: 300000,
    maxSolveAttempts: 2,
    maxElectiveCombinationAttempts: 200,
    consecutivePreservationWeight: 5,
    clock: () => Date.now(),
    createRandom: (seed) => new SeededRandom(seed),
    onLog: () => undefined,
};
// ============================================================================
// Seeded RNG (deterministic, given a seed). Stable across runs for a fixed seed
// — sufficient for reproducible tests and the 25% option perturbation heuristic.
// ============================================================================
class SeededRandom {
    constructor(seed) {
        this.seed = seed >>> 0;
    }
    nextDouble() {
        this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
        return (this.seed >>> 0) / 0x100000000;
    }
}
class ConflictGrid {
    constructor() {
        // staffOcc: "${staffId}|${day}" -> 6-bit mask (P1=bit0 .. P6=bit5).
        this.staffOcc = new Map();
        // sectionOcc: "${semesterId}|${sectionId}|${day}" -> Map<object, SectionOcc>.
        this.sectionOcc = new Map();
        // staffGroupKey: "${staffId}|${sectionId}|${day}|${period}" -> groupKey.
        this.staffGroupKey = new Map();
        // groupWindow: "${semesterId}|${sectionId}|${electiveGroup}|${occurrence}" -> GroupWindow.
        this.groupWindow = new Map();
    }
    static periodMask(startOrder, endOrder) {
        let mask = 0;
        for (let p = startOrder; p <= endOrder; p++)
            mask |= 1 << (p - 1);
        return mask;
    }
    static dayMask(staffOcc, staffId, day) {
        return staffOcc.get(`${staffId}|${day}`) ?? 0;
    }
    static orDay(staffOcc, staffId, day, mask) {
        const key = `${staffId}|${day}`;
        staffOcc.set(key, (staffOcc.get(key) ?? 0) | mask);
    }
    static andNotDay(staffOcc, staffId, day, mask) {
        const key = `${staffId}|${day}`;
        const next = (staffOcc.get(key) ?? 0) & ~mask;
        if (next === 0)
            staffOcc.delete(key);
        else
            staffOcc.set(key, next);
    }
    /** Can the unit occupy (day, startOrder..endOrder) given current occupancy? */
    canPlace(staffIds, sectionIds, semesterId, day, startOrder, endOrder, electiveGroup) {
        const mask = ConflictGrid.periodMask(startOrder, endOrder);
        for (const id of staffIds) {
            const conflict = ConflictGrid.dayMask(this.staffOcc, id, day) & mask;
            if (conflict !== 0) {
                if (electiveGroup === null)
                    return false;
                if (!this.staffElectiveAllows(id, sectionIds, day, startOrder, endOrder, conflict, electiveGroup)) {
                    return false;
                }
            }
        }
        if (semesterId !== null) {
            for (const id of sectionIds) {
                const occMap = this.sectionOcc.get(`${semesterId}|${id}|${day}`);
                if (!occMap)
                    continue;
                for (const o of occMap.values()) {
                    if ((o.mask & mask) === 0)
                        continue;
                    if (electiveGroup === null ||
                        o.groupKey === null ||
                        electiveGroup !== o.groupKey ||
                        o.start !== startOrder ||
                        o.end !== endOrder) {
                        return false;
                    }
                }
            }
        }
        return true;
    }
    staffElectiveAllows(staffId, sectionIds, day, startOrder, endOrder, conflict, electiveGroup) {
        for (const secId of sectionIds) {
            let allSameGroup = true;
            for (let p = startOrder; p <= endOrder; p++) {
                if ((conflict & (1 << (p - 1))) === 0)
                    continue;
                const existing = this.staffGroupKey.get(`${staffId}|${secId}|${day}|${p}`);
                if (existing === null || existing === undefined || existing !== electiveGroup) {
                    allSameGroup = false;
                    break;
                }
            }
            if (allSameGroup)
                return true;
        }
        return false;
    }
    forcedWindow(electiveGroup, sectionId, semesterId, occurrence) {
        if (semesterId === null)
            return null;
        const w = this.groupWindow.get(`${semesterId}|${sectionId}|${electiveGroup}|${occurrence}`);
        return w ? [w.day, w.start, w.end] : null;
    }
    place(staffIds, sectionIds, semesterId, day, startOrder, endOrder, electiveGroup, unitKey, occurrence) {
        const mask = ConflictGrid.periodMask(startOrder, endOrder);
        for (const id of staffIds) {
            ConflictGrid.orDay(this.staffOcc, id, day, mask);
            if (electiveGroup !== null) {
                for (const secId of sectionIds) {
                    for (let p = startOrder; p <= endOrder; p++) {
                        this.staffGroupKey.set(`${id}|${secId}|${day}|${p}`, electiveGroup);
                    }
                }
            }
        }
        if (semesterId !== null) {
            const secKeyBase = `${semesterId}`;
            for (const id of sectionIds) {
                const dayKey = `${secKeyBase}|${id}|${day}`;
                const occs = this.sectionOcc.get(dayKey) ?? new Map();
                occs.set(unitKey, { mask, start: startOrder, end: endOrder, groupKey: electiveGroup });
                this.sectionOcc.set(dayKey, occs);
                if (electiveGroup !== null) {
                    const gwKey = `${secKeyBase}|${id}|${electiveGroup}|${occurrence}`;
                    if (!this.groupWindow.has(gwKey)) {
                        const owner = staffIds.size > 0 ? [...staffIds][0] : `owner-${Math.random().toString(36).slice(2)}`;
                        this.groupWindow.set(gwKey, { ownerKey: owner, day, start: startOrder, end: endOrder });
                    }
                }
            }
        }
    }
    remove(staffIds, sectionIds, semesterId, day, startOrder, endOrder, electiveGroup, unitKey, occurrence) {
        const mask = ConflictGrid.periodMask(startOrder, endOrder);
        for (const id of staffIds) {
            ConflictGrid.andNotDay(this.staffOcc, id, day, mask);
            if (electiveGroup !== null) {
                for (const secId of sectionIds) {
                    for (let p = startOrder; p <= endOrder; p++) {
                        this.staffGroupKey.delete(`${id}|${secId}|${day}|${p}`);
                    }
                }
            }
        }
        if (semesterId !== null) {
            const secKeyBase = `${semesterId}`;
            for (const id of sectionIds) {
                const dayKey = `${secKeyBase}|${id}|${day}`;
                const occs = this.sectionOcc.get(dayKey);
                if (!occs)
                    continue;
                occs.delete(unitKey);
                if (electiveGroup !== null) {
                    let survivor = false;
                    for (const o of occs.values()) {
                        if (o.groupKey === electiveGroup && o.start === startOrder && o.end === endOrder) {
                            survivor = true;
                            break;
                        }
                    }
                    if (!survivor) {
                        this.groupWindow.delete(`${secKeyBase}|${id}|${electiveGroup}|${occurrence}`);
                    }
                }
                if (occs.size === 0) {
                    this.sectionOcc.delete(dayKey);
                }
            }
        }
    }
    placeElectiveGroup(staffIds, sectionId, semesterId, electiveGroup, memberKeys, memberPPS, memberStaffIds, windows) {
        let occurrence = 1;
        for (const w of windows) {
            const mask = ConflictGrid.periodMask(w.startOrder, w.endOrder);
            const windowStaff = new Set();
            for (let i = 0; i < memberKeys.length; i++) {
                if (w.endOrder - w.startOrder + 1 === memberPPS[i]) {
                    for (const sid of memberStaffIds[i])
                        windowStaff.add(sid);
                }
            }
            for (const id of windowStaff) {
                ConflictGrid.orDay(this.staffOcc, id, w.day, mask);
                for (let p = w.startOrder; p <= w.endOrder; p++) {
                    this.staffGroupKey.set(`${id}|${sectionId}|${w.day}|${p}`, electiveGroup);
                }
            }
            if (semesterId !== null) {
                const dayKey = `${semesterId}|${sectionId}|${w.day}`;
                const occs = this.sectionOcc.get(dayKey) ?? new Map();
                for (let i = 0; i < memberKeys.length; i++) {
                    const pps = memberPPS[i];
                    if (w.endOrder - w.startOrder + 1 !== pps)
                        continue;
                    occs.set(memberKeys[i], { mask, start: w.startOrder, end: w.endOrder, groupKey: electiveGroup });
                }
                this.sectionOcc.set(dayKey, occs);
                const gwKey = `${semesterId}|${sectionId}|${electiveGroup}|${occurrence}`;
                if (!this.groupWindow.has(gwKey)) {
                    const owner = staffIds.size > 0 ? [...staffIds][0] : `owner-${Math.random().toString(36).slice(2)}`;
                    this.groupWindow.set(gwKey, { ownerKey: owner, day: w.day, start: w.startOrder, end: w.endOrder });
                }
            }
            occurrence++;
        }
    }
    removeElectiveGroup(staffIds, sectionId, semesterId, electiveGroup, memberKeys, memberPPS, memberStaffIds, windows) {
        let occurrence = 1;
        for (const w of windows) {
            const mask = ConflictGrid.periodMask(w.startOrder, w.endOrder);
            const windowStaff = new Set();
            for (let i = 0; i < memberKeys.length; i++) {
                if (w.endOrder - w.startOrder + 1 === memberPPS[i]) {
                    for (const sid of memberStaffIds[i])
                        windowStaff.add(sid);
                }
            }
            for (const id of windowStaff) {
                ConflictGrid.andNotDay(this.staffOcc, id, w.day, mask);
                for (let p = w.startOrder; p <= w.endOrder; p++) {
                    this.staffGroupKey.delete(`${id}|${sectionId}|${w.day}|${p}`);
                }
            }
            if (semesterId !== null) {
                const dayKey = `${semesterId}|${sectionId}|${w.day}`;
                const occs = this.sectionOcc.get(dayKey);
                if (occs) {
                    for (const key of memberKeys)
                        occs.delete(key);
                    if (occs.size === 0)
                        this.sectionOcc.delete(dayKey);
                }
                this.groupWindow.delete(`${semesterId}|${sectionId}|${electiveGroup}|${occurrence}`);
            }
            occurrence++;
        }
    }
    getFrozenStaffCount() {
        const staffWithOccupancy = new Set();
        for (const key of this.staffOcc.keys()) {
            const mask = this.staffOcc.get(key) ?? 0;
            if (mask !== 0)
                staffWithOccupancy.add(key.split('|')[0]);
        }
        return staffWithOccupancy.size;
    }
    getFrozenSectionCount() {
        const sectionDaysWithOccupancy = new Set();
        for (const key of this.sectionOcc.keys()) {
            const parts = key.split('|');
            const occs = this.sectionOcc.get(key) ?? new Map();
            if (occs.size > 0)
                sectionDaysWithOccupancy.add(`${parts[0]}|${parts[1]}`);
        }
        return sectionDaysWithOccupancy.size;
    }
    /** Expose staff occupancy map for the cheap feasibility check (read-only). */
    staffOccMap() {
        return this.staffOcc;
    }
    /** Expose section occupancy for a (semester, section, day). */
    sectionOccs(semesterId, sectionId, day) {
        return this.sectionOcc.get(`${semesterId}|${sectionId}|${day}`);
    }
    /** Expose staff group-key for a specific period (read-only). */
    getStaffGroupKey(staffId, sectionId, day, period) {
        return this.staffGroupKey.get(`${staffId}|${sectionId}|${day}|${period}`);
    }
    /**
     * Return all sectionId -> groupKey mappings for a staff member on a given
     * day+period. Mirrors Java's iteration over
     * ConflictGrid.staffGroupKeys (staffId -> sectionId -> day -> period -> groupKey).
     * Used by hasCrossSectionStaffConflict to detect cross-section lecturer
     * double-booking.
     */
    getStaffGroupKeysAtPeriod(staffId, day, period) {
        const result = new Map();
        const prefix = `${staffId}|`;
        for (const [key, value] of this.staffGroupKey.entries()) {
            if (!key.startsWith(prefix))
                continue;
            const parts = key.split('|');
            // key format: staffId|sectionId|day|period
            if (parts.length === 4 && parts[2] === String(day) && parts[3] === String(period)) {
                result.set(parts[1], value);
            }
        }
        return result;
    }
}
exports.ConflictGrid = ConflictGrid;
class SchedulingUnit {
    constructor(input) {
        this.label = input.label;
        this.assignment = input.assignment;
        this.group = input.group;
        this.staffIds = input.staffIds;
        this.sectionIds = input.sectionIds;
        this.sessionsPerWeek = input.sessionsPerWeek;
        this.periodsPerSession = input.periodsPerSession;
        this.priority = input.priority;
        this.structuralPriority = input.structuralPriority;
        this.semesterId = input.semesterId;
        this.electiveGroup = input.electiveGroup;
        this.anchorSectionId = input.anchorSectionId;
        this.anchorSectionName = input.anchorSectionName;
        this.sectionNamesLabel = input.sectionNamesLabel;
        this.meetingType = input.meetingType;
    }
    isElective() {
        return this.electiveGroup !== null;
    }
    isCombined() {
        return this.group !== null;
    }
}
exports.SchedulingUnit = SchedulingUnit;
// ============================================================================
// Solver context (limits, deadlines, counters).
// ============================================================================
class SolverContext {
    constructor(generationDeadlineMs, startTimeMs, semesterMaxTimeMs) {
        this.electiveCombos = 0;
        this.totalSolveAttempts = 0;
        this.totalNodes = 0;
        this.forwardCheckPrunes = 0;
        this.candidatesSkipped = 0;
        this.generationDeadlineMs = generationDeadlineMs;
        this.startTimeMs = startTimeMs;
        this.semesterDeadlineMs = Math.min(generationDeadlineMs, startTimeMs + semesterMaxTimeMs);
    }
    elapsedMs(now) {
        return now() - this.startTimeMs;
    }
    isTimeUp(now) {
        return now() >= this.semesterDeadlineMs || now() >= this.generationDeadlineMs;
    }
}
// Lightweight diagnostics mirror (no Spring logger).
class SolverDiag {
    constructor() {
        this.nodesExplored = 0;
        this.depthMax = 0;
        this.gvpCalls = 0;
        this.canPlaceCalls = 0;
        this.cacheHits = 0;
        this.cacheMisses = 0;
        this.mrvCalls = 0;
        this.mrvUnitsScanned = 0;
        this.anchorPhase = false;
        this.placements = 0;
        this.backtracks = 0;
    }
    reset() {
        this.nodesExplored = 0;
        this.depthMax = 0;
        this.gvpCalls = 0;
        this.canPlaceCalls = 0;
        this.cacheHits = 0;
        this.cacheMisses = 0;
        this.mrvCalls = 0;
        this.mrvUnitsScanned = 0;
        this.anchorPhase = false;
        this.placements = 0;
        this.backtracks = 0;
    }
}
// ============================================================================
// Validation helpers
// ============================================================================
function extractCurriculumSemester(courseCode) {
    if (!courseCode)
        return null;
    const dashIdx = courseCode.lastIndexOf('-');
    if (dashIdx < 0 || dashIdx + 3 >= courseCode.length)
        return null;
    const numeric = courseCode.substring(dashIdx + 1);
    if (numeric.length < 2)
        return null;
    const c0 = numeric.charAt(0);
    const c1 = numeric.charAt(1);
    if (!isDigit(c0) || !isDigit(c1))
        return null;
    const d0 = c0.charCodeAt(0) - 48;
    const d1 = c1.charCodeAt(0) - 48;
    if (d0 < 1 || d0 > 4 || d1 < 1 || d1 > 2)
        return null;
    return (d0 - 1) * 2 + d1;
}
function isDigit(ch) {
    return ch >= '0' && ch <= '9';
}
function validateCourseSemesterCode(course) {
    const expectedSem = extractCurriculumSemester(course.courseCode);
    if (expectedSem === null)
        return null;
    const sem = course.semesterNo != null ? course.semesterNo : null;
    if (sem !== null && sem !== expectedSem) {
        return `course code ${course.courseCode} implies Semester ${expectedSem} but course is assigned to Semester ${sem}`;
    }
    return null;
}
function validateCourseGenerationScope(course, scope) {
    const expectedSem = extractCurriculumSemester(course.courseCode);
    if (expectedSem === null)
        return null;
    if (course.semesterId === null || course.semesterId === undefined)
        return null;
    if (!scope.has(course.semesterId)) {
        return `course code ${course.courseCode} belongs to Semester ${expectedSem} but generation scope does not include Semester ${course.semesterNo ?? '?'}`;
    }
    return null;
}
function validateCsCtSeparation(assignment) {
    const code = assignment.course.courseCode;
    if (!code)
        return null;
    const semNo = assignment.course.semesterNo;
    if (semNo === null || semNo === undefined || semNo < 3)
        return null;
    const sectionName = assignment.section.sectionName;
    const isCT = code.startsWith('CT');
    const isCS = code.startsWith('CS') && !code.startsWith('CST');
    if (isCT && sectionName !== 'CT') {
        return `CT course ${code} must be assigned to CT section, not ${sectionName}`;
    }
    if (isCS && sectionName === 'CT') {
        return `CS course ${code} must not be assigned to CT section`;
    }
    return null;
}
function validateLecturerOwnership(assignment) {
    const staffUnitId = assignment.staff.unitId ?? null;
    const courseUnitId = assignment.course.unitId ?? null;
    if (staffUnitId !== null && courseUnitId !== null && staffUnitId !== courseUnitId) {
        return `lecturer ${assignment.staff.staffName} belongs to ${assignment.staff.unitName ?? '?'} but course ${assignment.course.courseCode} belongs to ${assignment.course.unitName ?? '?'}`;
    }
    return null;
}
function inScope(assignment, scope) {
    if (scope.size === 0)
        return true;
    const semId = assignment.course.semesterId ?? null;
    if (semId === null || !scope.has(semId))
        return false;
    const sections = scope.get(semId);
    return sections == null || sections.size === 0 || sections.has(assignment.sectionId);
}
function groupSemesterInScope(member, scope) {
    if (scope.size === 0)
        return true;
    const semId = member.group.course.semesterId ?? null;
    return semId !== null && scope.has(semId);
}
function describe(assignment) {
    const semNo = assignment.course.semesterNo ?? null;
    return `Semester ${semNo ?? '?'} / Section ${assignment.section.sectionName} / ${assignment.course.courseCode}`;
}
function describeGroup(members) {
    const group = members[0].group;
    const semNo = group.course.semesterNo ?? null;
    const names = [...members]
        .map((m) => m.assignment.section.sectionName)
        .sort()
        .join(' + ');
    return `Semester ${semNo ?? '?'} / Sections ${names} / ${group.course.courseCode}`;
}
// ============================================================================
// Structural priority (classifyCourseShape)
// ============================================================================
function classifyCourseShape(reqs) {
    let onePeriodSessions = 0;
    let twoPeriodSessions = 0;
    let has2x1 = false;
    let has1x2 = false;
    let allOnePeriod = true;
    for (const r of reqs) {
        const spw = r.sessionsPerWeek;
        const pps = r.periodsPerSession;
        if (pps === 1) {
            onePeriodSessions += spw;
            if (spw === 2)
                has2x1 = true;
        }
        else {
            allOnePeriod = false;
            if (pps === 2) {
                twoPeriodSessions += spw;
                if (spw === 1)
                    has1x2 = true;
            }
        }
    }
    if (allOnePeriod && onePeriodSessions >= 4)
        return 1;
    if (has2x1 && has1x2)
        return 2;
    if (twoPeriodSessions >= 2)
        return 3;
    return 4;
}
// ============================================================================
// Build scheduling units (port of buildSchedulingUnits)
// ============================================================================
function buildSchedulingUnits(singletons, membersByGroup, requirementsByCourse, scope) {
    const units = [];
    const priorityByCourse = new Map();
    // Groups first (priority 0).
    for (const [, members] of membersByGroup) {
        const group = members[0].group;
        const course = group.course;
        const semId = course.semesterId ?? null;
        if (scope.size > 0 && (semId === null || !scope.has(semId)))
            continue;
        const staffIds = new Set();
        const sectionIds = new Set();
        for (const m of members) {
            if (!inScope(m.assignment, scope))
                continue;
            staffIds.add(m.assignment.staffId);
            sectionIds.add(m.assignment.sectionId);
        }
        if (sectionIds.size === 0)
            continue;
        const reqs = requirementsByCourse.get(course._id) ?? [];
        const structuralPriority = priorityByCourse.get(course._id) ?? classifyCourseShape(reqs);
        priorityByCourse.set(course._id, structuralPriority);
        const sortedMemberNames = [...members]
            .map((m) => m.assignment.section.sectionName)
            .sort();
        const anchorName = sortedMemberNames[0];
        const anchorSectionId = members
            .find((m) => anchorName === m.assignment.section.sectionName)
            ?.assignment.sectionId ?? null;
        const sectionNamesLabel = sortedMemberNames.join('+');
        for (const req of reqs) {
            units.push(new SchedulingUnit({
                label: `${describeGroup(members)} / ${req.meetingType}`,
                assignment: null,
                group,
                staffIds,
                sectionIds,
                sessionsPerWeek: req.sessionsPerWeek,
                periodsPerSession: req.periodsPerSession,
                priority: 0,
                structuralPriority,
                semesterId: semId,
                electiveGroup: null,
                anchorSectionId,
                anchorSectionName: anchorName,
                sectionNamesLabel,
                meetingType: req.meetingType,
            }));
        }
    }
    // Singletons (priority 1).
    const priorityCache = new Map();
    for (const a of singletons) {
        const staffIds = new Set([a.staffId]);
        const sectionIds = new Set([a.sectionId]);
        const semId = a.course.semesterId ?? null;
        const electiveGroup = !a.course.isRequired && semId !== null ? `${semId}|${a.sectionId}` : null;
        const reqs = requirementsByCourse.get(a.courseId) ?? [];
        const structuralPriority = priorityCache.get(a.courseId) ?? classifyCourseShape(reqs);
        priorityCache.set(a.courseId, structuralPriority);
        for (const req of reqs) {
            units.push(new SchedulingUnit({
                label: `${describe(a)} / ${req.meetingType}`,
                assignment: a,
                group: null,
                staffIds,
                sectionIds,
                sessionsPerWeek: req.sessionsPerWeek,
                periodsPerSession: req.periodsPerSession,
                priority: 1,
                structuralPriority: electiveGroup !== null ? 4 : structuralPriority,
                semesterId: semId,
                electiveGroup,
                anchorSectionId: a.sectionId,
                anchorSectionName: a.section.sectionName,
                sectionNamesLabel: a.section.sectionName,
                meetingType: req.meetingType,
            }));
        }
    }
    units.sort((a, b) => a.priority - b.priority ||
        b.periodsPerSession - a.periodsPerSession ||
        b.sessionsPerWeek - a.sessionsPerWeek);
    return units;
}
// ============================================================================
// Capacity pre-check (port of checkCapacityPreconditions)
// ============================================================================
const MAX_SLOTS_PER_SECTION = 6 * 5; // 30 period-slots/week
function checkCapacityPreconditions(units, failureReport) {
    const periodsByCourse = new Map();
    for (const u of units) {
        periodsByCourse.set(courseKey(u), (periodsByCourse.get(courseKey(u)) ?? 0) + u.sessionsPerWeek * u.periodsPerSession);
    }
    const electiveMaxBySection = new Map();
    const contributionBySection = new Map();
    const periodsBySection = new Map();
    const counted = new Map();
    for (const u of units) {
        const total = periodsByCourse.get(courseKey(u)) ?? 0;
        const code = courseCodeOfUnit(u);
        for (const sectionId of u.sectionIds) {
            const seen = counted.get(courseKey(u)) ?? new Set();
            if (!seen.add(sectionId))
                continue;
            counted.set(courseKey(u), seen);
            if (u.isElective()) {
                const firstSec = [...u.sectionIds][0];
                const key = `${firstSec}|${u.electiveGroup ?? ''}`;
                electiveMaxBySection.set(key, Math.max(electiveMaxBySection.get(key) ?? 0, total));
            }
            else {
                const byCode = contributionBySection.get(sectionId) ?? new Map();
                byCode.set(code, (byCode.get(code) ?? 0) + total);
                contributionBySection.set(sectionId, byCode);
                periodsBySection.set(sectionId, (periodsBySection.get(sectionId) ?? 0) + total);
            }
        }
    }
    for (const [key, value] of electiveMaxBySection) {
        const secId = key.split('|')[0];
        const bySec = contributionBySection.get(secId) ?? new Map();
        bySec.set(`(elective group) ${key.split('|').slice(1).join('|')}`, value);
        contributionBySection.set(secId, bySec);
        periodsBySection.set(secId, (periodsBySection.get(secId) ?? 0) + value);
    }
    for (const [sectionId, required] of periodsBySection) {
        if (required > MAX_SLOTS_PER_SECTION) {
            const contributions = contributionBySection.get(sectionId) ?? new Map();
            failureReport.push(describeCapacityOverload(sectionId, required, MAX_SLOTS_PER_SECTION, contributions));
            return false;
        }
    }
    return true;
}
function courseKey(u) {
    return u.group ?? u.assignment;
}
function courseCodeOfUnit(u) {
    if (u.group?.course)
        return u.group.course.courseCode;
    return u.assignment?.course.courseCode ?? '?';
}
function describeCapacityOverload(sectionId, required, maxSlots, contributions) {
    const lines = [
        `Section ${sectionId} requires ${required} period-slots/week but only ${maxSlots} are available (5 days x 6 periods).`,
        `Reduce weekly periods of this cohort's curriculum by ${required - maxSlots}.`,
    ];
    const sorted = [...contributions.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    for (const [k, v] of sorted)
        lines.push(`  - ${k}: ${v} periods/week`);
    return lines.join('\n');
}
// ============================================================================
// Cheap feasibility pre-check (port of quickFeasibilityCheck)
// ============================================================================
function quickFeasibilityCheck(semUnits, slots, grid) {
    for (const u of semUnits) {
        if (u.isElective())
            continue;
        const opts = generateValidPlacements(u, new Set(), slots, grid);
        if (opts.length === 0)
            return false;
    }
    const electiveGroupMaxBySection = new Map();
    for (const u of semUnits) {
        if (!u.isElective())
            continue;
        for (const secId of u.sectionIds) {
            const key = `${secId}|${u.electiveGroup ?? ''}`;
            electiveGroupMaxBySection.set(key, Math.max(electiveGroupMaxBySection.get(key) ?? 0, u.sessionsPerWeek * u.periodsPerSession));
        }
    }
    const correctedElectivePeriods = new Map();
    for (const [key, value] of electiveGroupMaxBySection) {
        const secId = key.split('|')[0];
        correctedElectivePeriods.set(secId, (correctedElectivePeriods.get(secId) ?? 0) + value);
    }
    const requiredBySection = new Map();
    for (const u of semUnits) {
        if (u.isElective())
            continue;
        const periods = u.sessionsPerWeek * u.periodsPerSession;
        for (const secId of u.sectionIds) {
            requiredBySection.set(secId, (requiredBySection.get(secId) ?? 0) + periods);
        }
    }
    for (const [secId, required] of requiredBySection) {
        const elective = correctedElectivePeriods.get(secId) ?? 0;
        if (required + elective > MAX_SLOTS_PER_SECTION)
            return false;
    }
    for (const u of semUnits) {
        if (u.isElective())
            continue;
        for (const staffId of u.staffIds) {
            let daysWithFreeBlock = 0;
            for (let d = 1; d <= 5; d++) {
                const dayOcc = ConflictGrid.dayMask(grid.staffOccMap(), staffId, d);
                let found = false;
                for (let startIdx = 0; startIdx + u.periodsPerSession <= slots.length; startIdx++) {
                    if (!consecutiveSlots(slots, startIdx, u.periodsPerSession))
                        continue;
                    const startOrder = startIdx + 1;
                    const endOrder = startIdx + u.periodsPerSession;
                    const blockMask = ConflictGrid.periodMask(startOrder, endOrder);
                    if ((dayOcc & blockMask) === 0) {
                        found = true;
                        break;
                    }
                }
                if (found)
                    daysWithFreeBlock++;
            }
            if (daysWithFreeBlock < u.sessionsPerWeek)
                return false;
        }
    }
    return true;
}
// ============================================================================
// Elective group patterns
// ============================================================================
function enumerateElectiveGroupPatterns(semUnits, grid) {
    const electiveByGroupSection = new Map();
    for (const u of semUnits) {
        if (!u.isElective())
            continue;
        for (const secId of u.sectionIds) {
            const key = `${u.semesterId ?? ''}|${secId}|${u.electiveGroup ?? ''}`;
            const arr = electiveByGroupSection.get(key) ?? [];
            arr.push(u);
            electiveByGroupSection.set(key, arr);
        }
    }
    const descriptors = [];
    for (const [key, groupUnits] of electiveByGroupSection) {
        const first = groupUnits[0];
        const semesterId = first.semesterId ?? '';
        const sectionId = [...groupUnits[0].sectionIds][0];
        const electiveGroup = first.electiveGroup ?? '';
        const allStaffIds = new Set();
        for (const u of groupUnits)
            for (const sid of u.staffIds)
                allStaffIds.add(sid);
        const memberKeys = [];
        const memberPPS = [];
        const memberStaffIds = [];
        for (const u of groupUnits) {
            const keyObj = u.assignment ?? u.group;
            for (let i = 0; i < u.sessionsPerWeek; i++) {
                memberKeys.push(keyObj);
                memberPPS.push(u.periodsPerSession);
                memberStaffIds.push(u.staffIds);
            }
        }
        const pps = first.periodsPerSession;
        const desc = {
            key,
            semesterId,
            sectionId,
            electiveGroup,
            allStaffIds,
            groupUnits,
            memberKeys,
            memberPPS,
            memberStaffIds,
            pps,
            validCandidates: [],
            committedIndex: -1,
        };
        for (let d1 = 1; d1 <= 5; d1++) {
            for (let s1 = 1; s1 + pps - 1 <= 6; s1++) {
                const e1 = s1 + pps - 1;
                for (let d2 = d1 + 1; d2 <= 5; d2++) {
                    for (let s2 = 1; s2 + pps - 1 <= 6; s2++) {
                        const e2 = s2 + pps - 1;
                        const candidate = [
                            { day: d1, startOrder: s1, endOrder: e1 },
                            { day: d2, startOrder: s2, endOrder: e2 },
                        ];
                        if (validateElectiveGroupPattern(electiveGroup, groupUnits, allStaffIds, semesterId, sectionId, candidate, grid)) {
                            desc.validCandidates.push(candidate);
                        }
                    }
                }
            }
        }
        descriptors.push(desc);
    }
    return descriptors;
}
function validateElectiveGroupPattern(electiveGroup, groupUnits, allStaffIds, semesterId, sectionId, windows, grid) {
    for (const w of windows) {
        const mask = ConflictGrid.periodMask(w.startOrder, w.endOrder);
        const occs = grid.sectionOccs(semesterId, sectionId, w.day);
        if (occs) {
            for (const o of occs.values()) {
                if ((o.mask & mask) !== 0) {
                    if (o.groupKey === null ||
                        electiveGroup !== o.groupKey ||
                        o.start !== w.startOrder ||
                        o.end !== w.endOrder) {
                        return false;
                    }
                }
            }
        }
        for (const staffId of allStaffIds) {
            const conflict = ConflictGrid.dayMask(grid.staffOccMap(), staffId, w.day) & mask;
            if (conflict !== 0) {
                for (let p = w.startOrder; p <= w.endOrder; p++) {
                    if ((conflict & (1 << (p - 1))) === 0)
                        continue;
                    const existing = grid.getStaffGroupKey(staffId, sectionId, w.day, p);
                    if (existing === null || existing === undefined || existing !== electiveGroup) {
                        return false;
                    }
                }
            }
        }
    }
    return true;
}
function hasCrossSectionStaffConflict(desc, grid) {
    const staffIds = desc.allStaffIds;
    const sectionId = desc.sectionId;
    const windows = desc.validCandidates[desc.committedIndex];
    for (const staffId of staffIds) {
        for (const w of windows) {
            const occupied = ConflictGrid.dayMask(grid.staffOccMap(), staffId, w.day);
            const mask = ConflictGrid.periodMask(w.startOrder, w.endOrder);
            const conflict = occupied & mask;
            if (conflict === 0)
                continue;
            // Walk each conflicting period and check whether it comes from the
            // SAME section + SAME elective group (allowed) or from a DIFFERENT
            // section / non-elective (denied). Mirrors Java's iteration over all
            // sections in staffGroupKeys for the staff member.
            for (let p = w.startOrder; p <= w.endOrder; p++) {
                if ((conflict & (1 << (p - 1))) === 0)
                    continue;
                const keysAtPeriod = grid.getStaffGroupKeysAtPeriod(staffId, w.day, p);
                if (keysAtPeriod.size === 0) {
                    // occupied but no elective-group key anywhere = non-elective elsewhere
                    return true;
                }
                let sectionAllowed = false;
                for (const [otherSecId, otherGroup] of keysAtPeriod) {
                    if (otherSecId !== sectionId) {
                        // different section has the staff booked at this period => conflict
                        return true;
                    }
                    sectionAllowed = true;
                }
                if (!sectionAllowed)
                    return true;
            }
        }
    }
    return false;
}
function commitElectiveGroup(desc, candidateIndex, grid) {
    const windows = desc.validCandidates[candidateIndex];
    grid.placeElectiveGroup(desc.allStaffIds, desc.sectionId, desc.semesterId, desc.electiveGroup, desc.memberKeys, desc.memberPPS, desc.memberStaffIds, windows);
    desc.committedIndex = candidateIndex;
}
function rollbackElectiveGroup(desc, grid) {
    if (desc.committedIndex < 0)
        return;
    const windows = desc.validCandidates[desc.committedIndex];
    grid.removeElectiveGroup(desc.allStaffIds, desc.sectionId, desc.semesterId, desc.electiveGroup, desc.memberKeys, desc.memberPPS, desc.memberStaffIds, windows);
    desc.committedIndex = -1;
}
// ============================================================================
// Input validation (port of doGenerate validation rules, pure/in-memory).
// ============================================================================
function validateSolverInput(input) {
    const errors = [];
    const scope = input.scope ?? new Map();
    if (scope.size === 0) {
        errors.push('Generation scope is empty. No semesters were selected for this generation.');
    }
    const allAssignments = [...input.assignments];
    const groupedIds = new Set();
    for (const [, members] of input.groupMembersByGroup) {
        for (const m of members)
            groupedIds.add(m.assignment._id);
    }
    const singletons = allAssignments.filter((a) => !groupedIds.has(a._id));
    for (const a of allAssignments) {
        if (a.assignmentStatus === 'CANCELLED') {
            errors.push(`Cancelled teaching assignment ${a._id} must not be included in generation input.`);
        }
    }
    for (const a of singletons) {
        const course = a.course;
        const reqs = input.requirementsByCourse.get(course._id) ?? [];
        if (reqs.length === 0) {
            errors.push(`No course meeting requirement found for course ${course.courseCode}.`);
        }
        const semErr = validateCourseSemesterCode(course);
        if (semErr)
            errors.push(semErr);
        const scopeErr = validateCourseGenerationScope(course, scope);
        if (scopeErr)
            errors.push(scopeErr);
        const ctcErr = validateCsCtSeparation(a);
        if (ctcErr)
            errors.push(ctcErr);
        const ownErr = validateLecturerOwnership(a);
        if (ownErr)
            errors.push(ownErr);
        if (!inScope(a, scope)) {
            errors.push(`Assignment ${a._id} (${course.courseCode}) is outside the generation scope.`);
        }
    }
    for (const [, members] of input.groupMembersByGroup) {
        if (!groupSemesterInScope(members[0], scope)) {
            const course = members[0].group.course;
            errors.push(`Combined group for course ${course.courseCode} is outside the generation scope.`);
            continue;
        }
        const inGroupScope = members.every((m) => inScope(m.assignment, scope));
        if (!inGroupScope) {
            errors.push(`Combined group ${members[0].group._id} has member sections outside the generation scope.`);
        }
    }
    return errors;
}
// ============================================================================
// Elective combination search + main solver (threaded with created[] and diag)
// ============================================================================
function tryElectiveGroupCombinations(descriptors, depth, semUnits, slots, grid, sectionDayLoads, solverCtx, config, now, createRandom, failureReport, diag, created, generationId) {
    if (depth === descriptors.length) {
        solverCtx.electiveCombos++;
        if (solverCtx.electiveCombos > config.maxElectiveCombinationAttempts) {
            failureReport.push(`Exhausted ${config.maxElectiveCombinationAttempts} elective-group pattern combinations without finding a valid timetable. ` +
                'The constraint set may be too tight for the available time slots.');
            return false;
        }
        if (solverCtx.isTimeUp(now)) {
            failureReport.push(`Generation time limit reached after ${solverCtx.electiveCombos} elective combinations. ` +
                `Solver explored ${solverCtx.totalNodes} nodes.`);
            return false;
        }
        if (!quickFeasibilityCheck(semUnits, slots, grid))
            return false;
        return solveWithRestarts(semUnits, slots, grid, sectionDayLoads, solverCtx, config, now, createRandom, failureReport, diag, created, generationId);
    }
    const desc = descriptors[depth];
    if (desc.validCandidates.length === 0) {
        failureReport.push(`No valid elective group pattern found for ${desc.key}`);
        return false;
    }
    for (let ci = 0; ci < desc.validCandidates.length; ci++) {
        commitElectiveGroup(desc, ci, grid);
        if (hasCrossSectionStaffConflict(desc, grid)) {
            rollbackElectiveGroup(desc, grid);
            solverCtx.candidatesSkipped++;
            continue;
        }
        if (depth < descriptors.length - 1) {
            if (!quickFeasibilityCheck(semUnits, slots, grid)) {
                rollbackElectiveGroup(desc, grid);
                solverCtx.forwardCheckPrunes++;
                continue;
            }
        }
        if (tryElectiveGroupCombinations(descriptors, depth + 1, semUnits, slots, grid, sectionDayLoads, solverCtx, config, now, createRandom, failureReport, diag, created, generationId)) {
            return true;
        }
        if (solverCtx.electiveCombos > config.maxElectiveCombinationAttempts || solverCtx.isTimeUp(now)) {
            rollbackElectiveGroup(desc, grid);
            return false;
        }
        rollbackElectiveGroup(desc, grid);
        failureReport.length = 0;
    }
    return false;
}
function solveWithRestarts(semUnits, slots, grid, sectionDayLoads, solverCtx, config, now, createRandom, failureReport, diag, created, generationId) {
    diag.reset();
    const dependencies = computeDependencies(semUnits);
    for (let attempt = 0; attempt < config.maxSolveAttempts; attempt++) {
        if (solverCtx.isTimeUp(now))
            break;
        solverCtx.totalSolveAttempts++;
        const attemptUnits = [...semUnits];
        if (attempt > 0) {
            const rng = createRandom(0x5eed + attempt * 101);
            shuffle(attemptUnits, rng.nextDouble.bind(rng));
        }
        const counter = [0];
        const iterationLimitReached = [false];
        const usedDaysByCourse = new Map();
        const placedCounts = new Map();
        const candidateCache = new Map();
        if (solveRecursive(attemptUnits, slots, grid, usedDaysByCourse, placedCounts, sectionDayLoads, solverCtx, diag, config, now, createRandom, dependencies, candidateCache, counter, iterationLimitReached, failureReport, created, generationId)) {
            return true;
        }
        if (!iterationLimitReached[0])
            return false; // genuinely UNSAT
        failureReport.length = 0;
    }
    if (failureReport.length === 0) {
        failureReport.push('No valid timetable exists for the given constraints.');
    }
    return false;
}
function solveRecursive(units, slots, grid, usedDaysByCourse, placedCounts, sectionDayLoads, solverCtx, diag, config, now, createRandom, dependencies, candidateCache, counter, iterationLimitReached, failureReport, created, generationId) {
    const placedCount = countFullyPlaced(units, placedCounts);
    if (placedCount >= units.length)
        return true;
    solverCtx.totalNodes++;
    diag.nodesExplored++;
    counter[0]++;
    if (counter[0] > config.maxNodesPerAttempt || solverCtx.isTimeUp(now)) {
        iterationLimitReached[0] = true;
        return false;
    }
    const depth = placedCount;
    if (depth > diag.depthMax)
        diag.depthMax = depth;
    const bestUnit = selectMostConstrainedUnit(units, slots, grid, usedDaysByCourse, placedCounts, candidateCache, dependencies, diag);
    if (bestUnit === null)
        return true;
    const usedDays = usedDaysByCourse.get(courseKey(bestUnit)) ?? new Set();
    const options = generateValidPlacements(bestUnit, usedDays, slots, grid);
    if (options.length === 0) {
        if (failureReport.length === 0) {
            diagnoseUnit(bestUnit, slots, usedDays, failureReport);
        }
        return false;
    }
    const optionScores = new Map();
    for (const opt of options) {
        optionScores.set(opt, evaluatePlacement(bestUnit, opt, sectionDayLoads, grid, config.consecutivePreservationWeight));
    }
    options.sort((a, b) => optionScores.get(b) - optionScores.get(a));
    const rand = createRandom(0x5eed);
    for (let i = 1; i < options.length; i++) {
        if (rand.nextDouble() < 0.25) {
            const tmp = options[i];
            options[i] = options[i - 1];
            options[i - 1] = tmp;
        }
    }
    candidateCache.delete(bestUnit);
    for (const opt of options) {
        const occurrence = usedDays.size + 1;
        const periodCount = opt.endOrder - opt.startOrder + 1;
        grid.place(bestUnit.staffIds, bestUnit.sectionIds, bestUnit.semesterId, opt.day, opt.startOrder, opt.endOrder, bestUnit.electiveGroup, bestUnit, occurrence);
        for (const sectionId of bestUnit.sectionIds) {
            const key = `${bestUnit.semesterId ?? ''}|${sectionId}`;
            const loads = sectionDayLoads.get(key) ?? new Array(6).fill(0);
            loads[opt.day] += periodCount;
            sectionDayLoads.set(key, loads);
        }
        usedDays.add(opt.day);
        usedDaysByCourse.set(courseKey(bestUnit), usedDays);
        placedCounts.set(bestUnit, (placedCounts.get(bestUnit) ?? 0) + 1);
        created.push(buildPlacedSchedule(generationId, bestUnit, opt.day, opt.startIdx, slots));
        diag.placements++;
        invalidateAffected(bestUnit, dependencies, candidateCache);
        if (solveRecursive(units, slots, grid, usedDaysByCourse, placedCounts, sectionDayLoads, solverCtx, diag, config, now, createRandom, dependencies, candidateCache, counter, iterationLimitReached, failureReport, created, generationId)) {
            return true;
        }
        diag.backtracks++;
        placedCounts.set(bestUnit, (placedCounts.get(bestUnit) ?? 0) - 1);
        if ((placedCounts.get(bestUnit) ?? 0) <= 0)
            placedCounts.delete(bestUnit);
        grid.remove(bestUnit.staffIds, bestUnit.sectionIds, bestUnit.semesterId, opt.day, opt.startOrder, opt.endOrder, bestUnit.electiveGroup, bestUnit, occurrence);
        for (const sectionId of bestUnit.sectionIds) {
            const key = `${bestUnit.semesterId ?? ''}|${sectionId}`;
            const loads = sectionDayLoads.get(key);
            if (loads)
                loads[opt.day] -= periodCount;
        }
        usedDays.delete(opt.day);
        if (usedDays.size === 0)
            usedDaysByCourse.delete(courseKey(bestUnit));
        invalidateAffected(bestUnit, dependencies, candidateCache);
        created.pop();
    }
    return false;
}
function countFullyPlaced(units, placedCounts) {
    let placed = 0;
    for (const u of units) {
        if ((placedCounts.get(u) ?? 0) >= u.sessionsPerWeek)
            placed++;
        else
            break;
    }
    return placed;
}
function computeDependencies(units) {
    const deps = new Map();
    for (const u of units)
        deps.set(u, new Set());
    for (let i = 0; i < units.length; i++) {
        for (let j = i + 1; j < units.length; j++) {
            const a = units[i];
            const b = units[j];
            if (a.semesterId !== null && a.semesterId !== b.semesterId)
                continue;
            if (!isDisjoint(a.staffIds, b.staffIds) || !isDisjoint(a.sectionIds, b.sectionIds)) {
                deps.get(a).add(b);
                deps.get(b).add(a);
            }
        }
    }
    return deps;
}
function isDisjoint(a, b) {
    if (a.size === 0 || b.size === 0)
        return true;
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    for (const v of small)
        if (large.has(v))
            return false;
    return true;
}
// ============================================================================
// MRV selection (port of selectMostConstrainedUnit)
// ============================================================================
function selectMostConstrainedUnit(units, slots, grid, usedDaysByCourse, placedCounts, candidateCache, dependencies, diag) {
    let best = null;
    let bestPriority = Infinity;
    let bestCombined = false;
    let minOptions = Infinity;
    let anchorCandidate = null;
    let minCombinedOptions = Infinity;
    for (const u of units) {
        if ((placedCounts.get(u) ?? 0) >= u.sessionsPerWeek)
            continue;
        const priority = u.structuralPriority;
        const combined = u.isCombined();
        const usedDays = usedDaysByCourse.get(courseKey(u)) ?? new Set();
        let options = candidateCache.get(u);
        if (options === undefined || usedDays.size > 0) {
            options = generateValidPlacements(u, usedDays, slots, grid);
            candidateCache.set(u, options);
            diag.cacheMisses++;
        }
        else {
            diag.cacheHits++;
        }
        const optionsCount = options.length;
        diag.mrvUnitsScanned++;
        if (optionsCount === 0) {
            diag.anchorPhase = combined;
            return u;
        }
        if (combined) {
            if (optionsCount < minCombinedOptions) {
                anchorCandidate = u;
                minCombinedOptions = optionsCount;
            }
        }
        if (best === null) {
            best = u;
            bestPriority = priority;
            bestCombined = combined;
            minOptions = optionsCount;
        }
        else if (priority < bestPriority) {
            best = u;
            bestPriority = priority;
            bestCombined = combined;
            minOptions = optionsCount;
        }
        else if (priority === bestPriority) {
            if (combined && !bestCombined) {
                best = u;
                bestCombined = true;
                minOptions = optionsCount;
            }
            else if (combined === bestCombined && optionsCount < minOptions) {
                best = u;
                minOptions = optionsCount;
            }
        }
    }
    diag.mrvCalls++;
    diag.anchorPhase = anchorCandidate !== null;
    if (anchorCandidate !== null)
        return anchorCandidate;
    return best;
}
function invalidateAffected(placed, dependencies, candidateCache) {
    const affected = dependencies.get(placed);
    if (affected) {
        for (const dep of affected) {
            candidateCache.delete(dep);
        }
    }
}
// ============================================================================
// Candidate generation & scoring
// ============================================================================
function generateValidPlacements(unit, usedDays, slots, grid) {
    const occurrence = usedDays.size + 1;
    let forced = null;
    if (unit.isElective() && unit.sectionIds.size > 0) {
        const sectionId = [...unit.sectionIds][0];
        const fw = grid.forcedWindow(unit.electiveGroup ?? '', sectionId, unit.semesterId ?? null, occurrence);
        if (fw) {
            if (fw[2] - fw[1] + 1 !== unit.periodsPerSession)
                forced = null;
            else
                forced = fw;
        }
    }
    const options = [];
    for (let day = 1; day <= 5; day++) {
        if (usedDays.has(day))
            continue;
        for (let startIdx = 0; startIdx + unit.periodsPerSession <= slots.length; startIdx++) {
            if (!consecutiveSlots(slots, startIdx, unit.periodsPerSession))
                continue;
            const startOrder = startIdx + 1;
            const endOrder = startIdx + unit.periodsPerSession;
            if (forced !== null &&
                (day !== forced[0] || startOrder !== forced[1] || endOrder !== forced[2])) {
                continue;
            }
            if (!grid.canPlace(unit.staffIds, unit.sectionIds, unit.semesterId, day, startOrder, endOrder, unit.electiveGroup)) {
                continue;
            }
            options.push(new PlacementOptionCls(day, startIdx, unit.periodsPerSession));
        }
    }
    return options;
}
class PlacementOptionCls {
    constructor(day, startIdx, periodsPerSession) {
        this.day = day;
        this.startIdx = startIdx;
        this.endIdx = startIdx + periodsPerSession - 1;
        this.startOrder = startIdx + 1;
        this.endOrder = startIdx + periodsPerSession;
    }
}
function evaluatePlacement(unit, opt, sectionDayLoads, grid, consecutiveWeight) {
    const dayBal = dayBalancePenalty(unit, opt, sectionDayLoads);
    const consec = consecutivePreservationPenalty(unit, opt, grid);
    let penalty = dayBal;
    if (consecutiveWeight > 0)
        penalty += consecutiveWeight * consec;
    return -penalty;
}
function consecutivePreservationPenalty(unit, opt, grid) {
    const placementMask = ConflictGrid.periodMask(opt.startOrder, opt.endOrder);
    let penalty = 0;
    for (const sectionId of unit.sectionIds) {
        let occ = 0;
        const occs = grid.sectionOccs(unit.semesterId ?? '', sectionId, opt.day);
        if (occs)
            for (const o of occs.values())
                occ |= o.mask;
        penalty += freeAdjacentWindows(occ) - freeAdjacentWindows(occ | placementMask);
    }
    return penalty;
}
function freeAdjacentWindows(mask) {
    let count = 0;
    for (let p = 1; p <= 5; p++) {
        const window = (1 << (p - 1)) | (1 << p);
        if ((mask & window) === 0)
            count++;
    }
    return count;
}
function dayBalancePenalty(unit, opt, sectionDayLoads) {
    let worst = 0;
    const periodCount = opt.endOrder - opt.startOrder + 1;
    for (const sectionId of unit.sectionIds) {
        const key = `${unit.semesterId ?? ''}|${sectionId}`;
        const base = sectionDayLoads.get(key);
        const loads = base ? base.slice() : new Array(6).fill(0);
        loads[opt.day] += periodCount;
        const penalty = dayImbalancePenalty(loads);
        if (penalty > worst)
            worst = penalty;
    }
    return worst;
}
function dayImbalancePenalty(loads) {
    let total = 0;
    for (let d = 1; d <= 5; d++)
        total += loads[d];
    const avg = total / 5;
    let ssd = 0;
    for (let d = 1; d <= 5; d++) {
        const dev = loads[d] - avg;
        ssd += dev * dev;
    }
    return Math.round(ssd);
}
// ============================================================================
// Slot helpers
// ============================================================================
function consecutiveSlots(slots, startIdx, perSession) {
    if (startIdx < 0 || perSession <= 0 || startIdx + perSession > slots.length)
        return false;
    for (let i = startIdx; i < startIdx + perSession - 1; i++) {
        const end = slots[i].endTime;
        const nextStart = slots[i + 1].startTime;
        if (end !== nextStart) {
            const curPeriod = slots[i].periodNo;
            const nextPeriod = slots[i + 1].periodNo;
            if (curPeriod === 3 && nextPeriod === 4)
                return true;
            return false;
        }
    }
    return true;
}
// ============================================================================
// Build schedule row (port of buildSchedule)
// ============================================================================
function buildPlacedSchedule(generationId, unit, day, startIdx, slots) {
    const startSlot = slots[startIdx];
    const endSlot = slots[startIdx + unit.periodsPerSession - 1];
    const course = unit.assignment?.course ?? unit.group?.course ?? null;
    const staffName = unit.assignment?.staff.staffName ?? (unit.group ? unit.group.course.courseCode : '');
    return {
        generationId,
        teachingAssignmentId: unit.assignment ? unit.assignment._id : null,
        teachingGroupId: unit.group ? unit.group._id : null,
        dayOfWeek: day,
        startSlotId: startSlot._id,
        endSlotId: endSlot._id,
        startPeriodNo: startSlot.periodNo,
        endPeriodNo: endSlot.periodNo,
        scheduleType: 'COURSE',
        scheduleStatus: 'PENDING',
        meetingType: unit.meetingType,
        courseCode: course?.courseCode ?? '?',
        courseName: course?.courseName ?? '?',
        staffName,
        staffIds: [...unit.staffIds],
        sectionName: unit.sectionNamesLabel,
        sectionIds: [...unit.sectionIds],
        semesterId: unit.semesterId,
        semesterNo: course?.semesterNo ?? null,
    };
}
// ============================================================================
// Fillers (port of placeSectionSpecial / freeSlotsFor)
// ============================================================================
function freeSlotsFor(semesterId, sectionId, slots, created) {
    const freeSlots = [];
    if (semesterId === null)
        return freeSlots;
    for (let day = 1; day <= 5; day++) {
        for (const slot of slots) {
            const order = slot.periodNo;
            const occupiedByCourse = created.some((s) => s.scheduleType === 'COURSE' &&
                s.sectionIds.includes(sectionId) &&
                s.semesterId === semesterId &&
                s.dayOfWeek === day &&
                s.startPeriodNo <= order &&
                s.endPeriodNo >= order);
            if (!occupiedByCourse)
                freeSlots.push([day, order]);
        }
    }
    return freeSlots;
}
function placeSectionSpecial(generationId, semesterId, sectionId, freeSlots, slots, created, placedKeys) {
    if (semesterId === null)
        return;
    let lms = 0;
    let assignmentCount = 0;
    const emptySlots = [];
    for (const fs of freeSlots) {
        const existing = fillerTypeAt(created, fs[0], fs[1]);
        if (existing === 'LMS')
            lms++;
        else if (existing === 'ASSIGNMENT')
            assignmentCount++;
        else
            emptySlots.push(fs);
    }
    const wantL = Math.ceil(freeSlots.length / 2);
    const wantA = freeSlots.length - wantL;
    for (const fs of emptySlots) {
        let type;
        if (lms < wantL && assignmentCount < wantA) {
            type = lms <= assignmentCount ? 'LMS' : 'ASSIGNMENT';
        }
        else if (lms < wantL) {
            type = 'LMS';
        }
        else if (assignmentCount < wantA) {
            type = 'ASSIGNMENT';
        }
        else {
            type = lms <= assignmentCount ? 'LMS' : 'ASSIGNMENT';
        }
        const key = `${type}#${semesterId}#${sectionId}#${fs[0]}#${fs[1]}`;
        if (!placedKeys.add(key))
            continue;
        if (type === 'LMS')
            lms++;
        else
            assignmentCount++;
        const slot = slots.find((s) => s.periodNo === fs[1]);
        if (!slot)
            continue;
        created.push({
            generationId,
            teachingAssignmentId: null,
            teachingGroupId: null,
            dayOfWeek: fs[0],
            startSlotId: slot._id,
            endSlotId: slot._id,
            startPeriodNo: slot.periodNo,
            endPeriodNo: slot.periodNo,
            scheduleType: type,
            scheduleStatus: 'PENDING',
            meetingType: null,
            courseCode: '',
            courseName: '',
            staffName: '',
            staffIds: [],
            sectionName: sectionId,
            sectionIds: [sectionId],
            semesterId,
            semesterNo: null,
        });
    }
}
function fillerTypeAt(created, day, period) {
    for (const s of created) {
        if (s.scheduleType === 'COURSE')
            continue;
        if (s.dayOfWeek === null || s.dayOfWeek === undefined)
            continue;
        if (s.dayOfWeek === day && s.startPeriodNo <= period && s.endPeriodNo >= period) {
            return s.scheduleType;
        }
    }
    return null;
}
// ============================================================================
// Diagnostics for failure
// ============================================================================
function diagnoseUnit(unit, slots, usedDays, failureReport) {
    const sb = [];
    sb.push(unit.label);
    sb.push(`  Required: ${unit.sessionsPerWeek} session(s) x ${unit.periodsPerSession} period(s)`);
    let anyValid = false;
    for (let day = 1; day <= 5; day++) {
        const dayUsed = usedDays.has(day);
        for (let startIdx = 0; startIdx + unit.periodsPerSession <= slots.length; startIdx++) {
            const startOrder = startIdx + 1;
            const endOrder = startIdx + unit.periodsPerSession;
            const window = `${dayName(day)} P${startOrder}-P${endOrder}`;
            if (dayUsed) {
                sb.push(`  ${window} -> USED_DAY`);
                continue;
            }
            if (!consecutiveSlots(slots, startIdx, unit.periodsPerSession)) {
                sb.push(`  ${window} -> INVALID_CONSECUTIVE_SLOT`);
                continue;
            }
            anyValid = true;
            sb.push(`  ${window} -> VALID`);
        }
    }
    if (!anyValid) {
        sb.push(`  No valid consecutive ${unit.periodsPerSession}-period slot available on any day`);
    }
    failureReport.push(sb.join('\n'));
}
function dayName(d) {
    return ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][d] ?? `Day${d}`;
}
// ============================================================================
// Utilities
// ============================================================================
function shuffle(arr, nextDouble) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(nextDouble() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
    }
}
// ============================================================================
// Public entry point
// ============================================================================
function solveTimetable(input, config = {}) {
    const cfg = { ...DEFAULT_CONFIG, ...config };
    const now = cfg.clock;
    const createRandom = cfg.createRandom;
    const startTimeMs = now();
    const generationDeadlineMs = startTimeMs + cfg.generationMaxTimeMs;
    const solverCtx = new SolverContext(generationDeadlineMs, startTimeMs, cfg.semesterMaxTimeMs);
    const diag = new SolverDiag();
    const failureReport = [];
    const created = [];
    // Pure in-memory validation (no DB).
    const validationErrors = validateSolverInput(input);
    if (validationErrors.length > 0) {
        return finalize(false, validationErrors.join('\n'), solverCtx, diag, created);
    }
    const scope = input.scope ?? new Map();
    const groupedAssignmentIds = new Set();
    for (const [, members] of input.groupMembersByGroup) {
        for (const m of members)
            groupedAssignmentIds.add(m.assignment._id);
    }
    const singletonAssignments = input.assignments.filter((a) => !groupedAssignmentIds.has(a._id));
    const allUnits = buildSchedulingUnits(singletonAssignments, input.groupMembersByGroup, input.requirementsByCourse, scope);
    const unitsBySemester = new Map();
    for (const u of allUnits) {
        const semId = u.semesterId ?? '';
        const arr = unitsBySemester.get(semId) ?? [];
        arr.push(u);
        unitsBySemester.set(semId, arr);
    }
    if (allUnits.length === 0) {
        failureReport.push('No courses or teaching assignments found for the selected term, semesters and sections');
        return finalize(false, failureReport.join('\n'), solverCtx, diag, created);
    }
    const grid = new ConflictGrid();
    const sectionDayLoads = new Map();
    for (const [semId, semUnits] of unitsBySemester) {
        if (solverCtx.isTimeUp(now)) {
            failureReport.push('Generation time limit reached. Remaining semesters skipped.');
            break;
        }
        const sem = input.semesters.get(semId) ?? null;
        const semLabel = sem ? `Sem-${sem.semesterNo}` : semId;
        cfg.onLog?.(`SEMESTER ${semLabel}: ${semUnits.length} scheduling units`);
        if (!checkCapacityPreconditions(semUnits, failureReport)) {
            return finalize(false, failureReport.join('\n'), solverCtx, diag, created);
        }
        const electiveDescriptors = enumerateElectiveGroupPatterns(semUnits, grid);
        for (const desc of electiveDescriptors) {
            if (desc.validCandidates.length === 0) {
                failureReport.push(`No valid elective group pattern found for group ${desc.electiveGroup} in section ${desc.sectionId}`);
                return finalize(false, failureReport.join('\n'), solverCtx, diag, created);
            }
        }
        electiveDescriptors.sort((a, b) => a.validCandidates.length - b.validCandidates.length);
        const ok = tryElectiveGroupCombinations(electiveDescriptors, 0, semUnits, input.timeSlots, grid, sectionDayLoads, solverCtx, cfg, now, createRandom, failureReport, diag, created, input.generationId);
        if (!ok) {
            return finalize(false, failureReport.join('\n'), solverCtx, diag, created);
        }
    }
    // If the semester loop exited early due to a time limit, report failure
    // rather than falling through to fillers/publish with a partial timetable.
    if (failureReport.length > 0) {
        return finalize(false, failureReport.join('\n'), solverCtx, diag, created);
    }
    // Fillers
    const gridFreeSlots = new Map();
    for (const s of created) {
        const semId = s.semesterId;
        if (semId === null)
            continue;
        for (const sectionId of s.sectionIds) {
            const key = `${semId}|${sectionId}`;
            if (!gridFreeSlots.has(key)) {
                gridFreeSlots.set(key, freeSlotsFor(semId, sectionId, input.timeSlots, created));
            }
        }
    }
    const placedFillers = new Set();
    const fillerOrder = [...gridFreeSlots.entries()]
        .sort((a, b) => a[1].length - b[1].length)
        .map(([k]) => k);
    for (const key of fillerOrder) {
        const [semId, sectionId] = key.split('|');
        placeSectionSpecial(input.generationId, semId, sectionId, gridFreeSlots.get(key), input.timeSlots, created, placedFillers);
    }
    diag.placements = created.filter((s) => s.scheduleType === 'COURSE').length;
    return finalize(true, '', solverCtx, diag, created);
}
function finalize(ok, failureReport, solverCtx, diag, created) {
    const diagnostics = {
        electiveCombos: solverCtx.electiveCombos,
        totalSolveAttempts: solverCtx.totalSolveAttempts,
        totalNodes: solverCtx.totalNodes,
        forwardCheckPrunes: solverCtx.forwardCheckPrunes,
        cacheHits: diag.cacheHits,
        cacheMisses: diag.cacheMisses,
        mrvCalls: diag.mrvCalls,
        canPlaceCalls: diag.canPlaceCalls,
        maxDepth: diag.depthMax,
        placements: diag.placements,
        backtracks: diag.backtracks,
    };
    if (ok) {
        return { ok: true, schedules: created, diagnostics };
    }
    return { ok: false, failureReport, diagnostics };
}
function emptyDiagnostics() {
    return {
        electiveCombos: 0,
        totalSolveAttempts: 0,
        totalNodes: 0,
        forwardCheckPrunes: 0,
        cacheHits: 0,
        cacheMisses: 0,
        mrvCalls: 0,
        canPlaceCalls: 0,
        maxDepth: 0,
        placements: 0,
        backtracks: 0,
    };
}
