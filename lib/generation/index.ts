// ============================================================================
// lib/generation — generation engine entry point.
//
// Exports the generation worker and MongoDB persistence port.
// ============================================================================

export { GenerationWorker } from './worker';
export { MongoPersistencePort } from './mongo-persistence';
export type {
  PersistencePort,
  GenerationDoc,
  AttemptScopedScheduleRow,
  WorkerConfig,
  SolverRunner,
} from './worker';
export type { SolverResult, SolverInput } from '../timetable/solver';
