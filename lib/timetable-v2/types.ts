export type V2MeetingType = 'LECTURE' | 'LAB' | 'PRACTICAL' | 'LISTENING';
export type V2RoomType = 'CLASS' | 'LAB' | 'PRACTICAL_LAB' | 'LANGUAGE_LAB' | 'THEATRE';
export type V2Building = 'MAIN' | 'NEW';

export const V2_MEETING_TYPES: readonly V2MeetingType[] = [
  'LECTURE',
  'LAB',
  'PRACTICAL',
  'LISTENING',
] as const;

export const V2_ALLOWED_FREQUENCIES = [2, 3, 4] as const;

export const V2_COL = {
  cmr: 'v2CourseMeetingRequirements',
  combinedClasses: 'v2CombinedClasses',
  electiveBlocks: 'v2ElectiveBlocks',
  teachingAssignments: 'v2TeachingAssignments',
  generationSessions: 'v2GenerationSessions',
  generatedSchedules: 'v2GeneratedSchedules',
  noveltyReservations: 'v2NoveltyReservations',
  generationFailures: 'v2GenerationFailures',
} as const;

export const V2_SHARED_READONLY_COL = {
  courses: 'courses',
  sections: 'sections',
  semesters: 'semesters',
  academicTerms: 'academicTerms',
  staff: 'staff',
  rooms: 'rooms',
  sectionRooms: 'sectionRooms',
  timeSlots: 'timeSlots',
} as const;

export interface V2SessionSlice {
  /** Number of sessions per week with this duration */
  sessionsPerWeek: number;
  /** Consecutive periods per session (1 or 2) */
  periodsPerSession: number;
}

export interface V2CourseMeetingRequirement {
  _id: string;
  courseId: string;
  courseCode: string;
  courseName?: string;
  semesterId: string;
  semesterNo: number;
  /** Optional section override; null/empty means applies to all sections of the course */
  sectionId: string | null;
  sectionName: string | null;
  meetingType: V2MeetingType;
  /** Total weekly periods required for this meeting type (must be preserved exactly) */
  totalWeeklyPeriods: number;
  /** Optional weekly session frequency (e.g. 2, 3, 4) */
  weeklySessionFrequency?: number | null;
  /** Optional periods per session (e.g. 1 or 2); when omitted, auto-distributed */
  periodsPerSession?: number | null;
  /** Resolved concrete session slices whose sum(sessions * periods) === totalWeeklyPeriods */
  resolvedDistribution: V2SessionSlice[];
  /** Whether auto-distribution was used */
  distributionSource: 'MANUAL' | 'AUTO';
  /** Phase 2: true when solver may flexibly choose valid 1p/2p partitions of totalWeeklyPeriods */
  flexibleDistribution?: boolean;
  /** Phase 2: import traceability */
  importFormat?: 'LEGACY_PPS_SPW' | 'TOTAL_PERIODS_ONLY' | 'MANUAL_UI';
  sourcePps?: number | null;
  sourceSpw?: number | null;
  /** Eligible for Combined LECTURE (always false for LAB, PRACTICAL, LISTENING) */
  combinedEligible: boolean;
  roomTypeRequirement: V2RoomType;
  createdAt: string;
  updatedAt: string;
}

export type V2AssignmentMode =
  | 'COMBINED_CO_TEACHING'
  | 'SECTION_OWNERSHIP'
  | 'COMPONENT_OWNERSHIP'
  | 'AUTO_DISTRIBUTED';

export type V2AssignmentSource =
  | 'EXCEL_EXPLICIT'
  | 'EXCEL_AUTO'
  | 'UI_EXPLICIT'
  | 'UI_AUTO'
  | 'LEGACY';

export interface V2RationalNumber {
  numerator: number;
  denominator: number;
}

export interface V2LecturerWorkloadCredit {
  staffId: string;
  staffName: string;
  sectionScope: string[];
  componentScope: V2MeetingType[];
  /** Exact rational responsibility share (e.g. 1/3 for 3 co-teachers, 1/1 for sole owner) */
  responsibilityShare: V2RationalNumber;
  /** Exact rational workload periods (e.g. 4/3 for 4p / 3 lecturers) */
  workloadPeriods: V2RationalNumber;
  /** Display decimal rounded to 4 places */
  workloadDecimal: number;
}

export interface V2CombinedClass {
  _id: string;
  courseId: string;
  courseCode: string;
  courseName?: string;
  semesterId: string;
  semesterNo: number;
  /** Strictly LECTURE only */
  meetingType: 'LECTURE';
  /** Explicit participating section IDs (e.g. A+B+C or A+B+CT) */
  sectionIds: string[];
  sectionNames: string[];
  /** Assigned lecturer staff IDs (co-teachers share the same combined class sessions; periods never multiplied) */
  staffIds: string[];
  staffNames: string[];
  groupName: string;
  /** Phase 2.3: formal assignment metadata & precision-safe balanced workload credits */
  assignmentMode?: 'COMBINED_CO_TEACHING';
  source?: V2AssignmentSource;
  workloadCredits?: V2LecturerWorkloadCredit[];
  createdAt: string;
  updatedAt: string;
}

export interface V2TeachingAssignment {
  _id: string;
  courseId: string;
  courseCode: string;
  courseName?: string;
  semesterId: string;
  semesterNo: number;
  sectionId: string;
  sectionName: string;
  /** Assigned lecturers for this section (or union of component lecturers for Physics component ownership) */
  staffIds: string[];
  staffNames: string[];
  /** Phase 2.3: formal assignment mode, provenance, optional component ownership (Physics), and workload credits */
  assignmentMode?: V2AssignmentMode;
  source?: V2AssignmentSource;
  componentAssignments?: Partial<Record<V2MeetingType, { staffIds: string[]; staffNames: string[] }>>;
  workloadCredits?: V2LecturerWorkloadCredit[];
  createdAt: string;
  updatedAt: string;
}

export interface V2RoomRef {
  _id: string;
  roomNumber: string;
  roomType: V2RoomType;
  building: V2Building;
  capacity: number;
  isActive: boolean;
  /** Phase 2.8: True ONLY for temporary in-memory simulation rooms (never persisted to official DB). */
  isHypothetical?: boolean;
}

export interface V2SectionRoomRef {
  semesterId: string;
  sectionId: string;
  roomId: string;
}

export interface V2ElectiveBlockAlternative {
  courseId: string;
  courseCode: string;
  courseName: string;
}

export interface V2ElectiveBlock {
  _id: string;
  blockCode: string;
  name: string;
  semesterId: string;
  semesterNo: number;
  year: number;
  meetingType: V2MeetingType;
  requiredPeriods: number;
  sectionIds: string[];
  sectionNames: string[];
  alternatives: V2ElectiveBlockAlternative[];
  status: 'active' | 'inactive';
  createdAt: string;
  updatedAt: string;
}

export interface V2ScheduledSession {
  _id: string;
  generationVersion: 'V2';
  generationId: string;
  courseId: string;
  courseCode: string;
  courseName: string;
  semesterId: string;
  semesterNo: number;
  sectionIds: string[];
  sectionNames: string[];
  combinedClassId: string | null;
  combinedSectionsLabel: string | null;
  /** Phase 2.5: shared Elective Block ID when this session is part of an approved Elective Block */
  electiveBlockId?: string | null;
  electiveBlockName?: string | null;
  staffIds: string[];
  staffNames: string[];
  meetingType: V2MeetingType;
  weeklySessionFrequency: number;
  totalWeeklyPeriods: number;
  periodsPerSession: number;
  /** Phase 2: auditable distribution pattern selected for this unit (e.g. "2+2", "2+1+1") */
  selectedDistribution?: string;
  dayOfWeek: number; // 1..5
  startPeriodNo: number; // 1..6
  endPeriodNo: number; // 1..6
  roomId: string;
  roomNumber: string;
  roomType: V2RoomType;
  building: V2Building;
  /** Phase 2.6: Distinguishes required academic courses ('COURSE', default) from residual free-cell activities ('LMS' | 'ASSIGNMENT'). */
  activityKind?: V2ActivityKind;
}

export type V2ActivityKind = 'COURSE' | 'LMS' | 'ASSIGNMENT';

export interface V2ResidualRequirement {
  /** Optional section scope; if omitted, applies to each section independently. */
  sectionId?: string | null;
  sectionName?: string | null;
  lmsPeriods: number;
  assignmentPeriods: number;
  /** Optional lecturer if a residual activity explicitly requires lecturer supervision. */
  staffIds?: string[];
  staffNames?: string[];
  /** Optional room if a residual activity explicitly requires a physical room. */
  roomId?: string | null;
  roomNumber?: string | null;
}

export interface V2FreeCell {
  dayOfWeek: number;
  periodNo: number;
}

export interface V2SectionResidualSummary {
  sectionId: string;
  sectionName: string;
  academicOccupiedPeriods: number;
  freeCellsBeforeResidual: number;
  requiredLmsPeriods: number;
  placedLmsPeriods: number;
  requiredAssignmentPeriods: number;
  placedAssignmentPeriods: number;
  remainingFreeCells: number;
  shortage: number;
}

export interface V2ResidualShortageDiagnostic {
  sectionId: string;
  sectionName: string;
  requiredLmsPeriods: number;
  requiredAssignmentPeriods: number;
  availableFreeCells: number;
  shortage: number;
  message: string;
}

export interface V2ResidualPlacementResult {
  ok: boolean;
  residualSessions: V2ScheduledSession[];
  finalSessions: V2ScheduledSession[];
  sectionSummaries: V2SectionResidualSummary[];
  shortages: V2ResidualShortageDiagnostic[];
}

export type V2GenerationMode = 'OFFICIAL' | 'SIMULATION';

export interface V2GlobalSemesterInput {
  semesterId: string;
  semesterNo: number;
  cmrs: readonly V2CourseMeetingRequirement[];
  combinedClasses: readonly V2CombinedClass[];
  electiveBlocks?: readonly V2ElectiveBlock[];
  teachingAssignments: readonly V2TeachingAssignment[];
  previousV2History?: readonly { structuralIdentity: string; structuralEntries: string[] }[];
  residualRequirements?: readonly V2ResidualRequirement[];
}

export interface V2GlobalSemesterResult {
  semesterId: string;
  semesterNo: number;
  generationId: string;
  randomSeed: number;
  academicSessions: V2ScheduledSession[];
  residualSessions: V2ScheduledSession[];
  sessions: V2ScheduledSession[];
  residualPlacement?: V2ResidualPlacementResult;
  structuralIdentity: string;
  structuralEntries: string[];
  noveltyScore: number;
  validationReport: V2ValidationReport;
  distributionSummary: V2DistributionSummary;
  nodesExplored: number;
  durationMs: number;
}

export interface V2GlobalGenerationResult {
  ok: boolean;
  outcome: V2SolverOutcome;
  mode: V2GenerationMode;
  simulationOnly: boolean;
  statusTag: 'OFFICIAL' | 'SIMULATION_ONLY';
  publishable: boolean;
  selectedSemesters: number[];
  officialLabRoomCount: number;
  hypotheticalLabRoomCount: number;
  effectiveLabRoomCount: number;
  hypotheticalRoomIds: string[];
  globalLecturerConflicts: number;
  globalRoomConflicts: number;
  semesters: V2GlobalSemesterResult[];
  labRoomPeriodUtilization: Record<string, number>;
  reasonCode?: string;
  message?: string;
  issues: V2ValidationIssue[];
  totalNodesExplored: number;
  durationMs: number;
}

export interface V2ValidationIssue {
  code: string;
  category: 'CMR' | 'COMBINED_CLASS' | 'TEACHING_ASSIGNMENT' | 'CONSTRAINT' | 'ROOM' | 'NOVELTY';
  message: string;
  courseCode?: string;
  semesterNo?: number;
  dayOfWeek?: number;
  periodNo?: number;
}

export interface V2ValidationReport {
  ok: boolean;
  issues: V2ValidationIssue[];
  summary: {
    totalSessions: number;
    totalPeriods: number;
    combinedLectureSessions: number;
    labSessions: number;
    practicalSessions: number;
    listeningSessions: number;
    roomsUsed: number;
  };
}

export type V2SoftTargetStatus =
  | 'WITHIN_TARGET'
  | 'ABOVE_TARGET_UNDER_CAP'
  | 'ABOVE_SOFT_CAP'
  | 'BELOW_TARGET'
  | 'NO_FLEXIBLE_UNITS';

export interface V2DistributionSummary {
  totalSessions: number;
  twoPeriodSessions: number;
  onePeriodSessions: number;
  /** Overall 2-period session ratio across ALL sessions (LAB + LECTURE + others) */
  twoPeriodRatio: number;
  /** Flexible eligible (non-LAB, e.g. LECTURE/Theatre) metrics — excludes mandatory 2p LAB */
  flexibleLectureSessions: number;
  flexibleLectureTwoPeriodSessions: number;
  flexibleLectureOnePeriodSessions: number;
  flexibleLectureTwoPeriodRatio: number;
  /** Mandatory LAB metrics (always 2 consecutive periods in Phase 2) */
  mandatoryLabSessions: number;
  mandatoryLabTwoPeriodSessions: number;
  mandatoryLabTwoPeriodRatio: number;
  /** Soft target status evaluated strictly on flexible LECTURE ratio (70-75% target, ~80% soft cap) */
  softTargetStatus: V2SoftTargetStatus;
  unitDistributions: Record<string, string>;
}

export type V2SolverOutcome =
  | 'SUCCESS'
  | 'PROVEN_INFEASIBLE'
  | 'SEARCH_EXHAUSTED'
  | 'INVALID_INPUT'
  | 'ACADEMIC_REVIEW_REQUIRED';

export interface V2SolverDiagnostics {
  outcome: V2SolverOutcome;
  contradictionProven: boolean;
  searchBudgetExhausted: boolean;
  constraintsChecked: string[];
  unplacedRequirements: Array<{
    courseCode: string;
    meetingType: V2MeetingType;
    sectionNames: string[];
    detail: string;
  }>;
  proofSummary?: string;
  nodesExplored: number;
  backtracks?: number;
  forwardCheckPrunes?: number;
  maxNodesPerAttempt: number;
  durationMs: number;
}

export interface V2GenerationSession {
  _id: string;
  generationVersion: 'V2';
  generationId: string;
  semesterId: string;
  semesterNo: number;
  academicYearId: string;
  academicYearLabel: string;
  randomSeed: number;
  structuralIdentity: string;
  structuralEntries: string[];
  noveltyScore: number; // 0..1 (1 = 100% novel / first generation)
  status: 'COMPLETED' | 'FAILED';
  isRegeneration: boolean;
  parentGenerationId: string | null;
  scheduleCount: number;
  /** Phase 2 / 2.2: auditable session distribution metrics for this generation */
  distributionSummary?: V2DistributionSummary;
  validationReport: V2ValidationReport;
  createdBy: string;
  createdAt: string;
}

export interface V2GenerationFailure {
  _id: string;
  generationVersion: 'V2';
  generationId: string;
  semesterId: string;
  academicYearId: string;
  randomSeed: number;
  outcome?: V2SolverOutcome;
  reasonCode: string;
  message: string;
  issues: V2ValidationIssue[];
  diagnostics?: V2SolverDiagnostics;
  createdBy: string;
  createdAt: string;
}

export interface V2NoveltyReservation {
  _id: string;
  generationVersion: 'V2';
  scopeKey: string;
  generationId: string;
  structuralIdentity: string;
  structuralEntries: string[];
  createdAt: string;
}

/** Deterministic seeded PRNG (Mulberry32). */
export function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
