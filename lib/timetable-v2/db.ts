import 'server-only';
import type { Collection, Db, Document } from 'mongodb';
import { getDb } from '@/lib/mongo';
import { V2_COL, V2_SHARED_READONLY_COL } from './types';

export const ALLOWED_V2_DATABASE = 'uniconnect_clone';

/**
 * Hard database isolation guard:
 * V2 MUST NEVER write to production `uniconnect` or any DB other than `uniconnect_clone`.
 */
export function assertV2Database(): Db {
  const db = getDb();
  const actualName = db.databaseName;
  if (actualName !== ALLOWED_V2_DATABASE) {
    throw new Error(
      `[V2 DB ISOLATION VIOLATION] Refusing V2 operation on database "${actualName}". ` +
        `V2 is strictly restricted to "${ALLOWED_V2_DATABASE}".`,
    );
  }
  return db;
}

export function v2Collection<T extends Document>(name: (typeof V2_COL)[keyof typeof V2_COL]): Collection<T> {
  const db = assertV2Database();
  return db.collection<T>(name);
}

export function v2SharedReadOnlyCollection<T extends Document>(
  name: (typeof V2_SHARED_READONLY_COL)[keyof typeof V2_SHARED_READONLY_COL],
): Collection<T> {
  const db = assertV2Database();
  return db.collection<T>(name);
}

let indexesEnsured = false;

/** Create all required V2 indexes and uniqueness constraints in `uniconnect_clone`. */
export async function ensureV2Indexes(): Promise<void> {
  if (indexesEnsured) return;
  const db = assertV2Database();

  await Promise.all([
    db.collection(V2_COL.cmr).createIndex(
      { semesterId: 1, courseId: 1, sectionId: 1, meetingType: 1 },
      { name: 'v2Cmr_scope_unique', unique: true },
    ),
    db.collection(V2_COL.combinedClasses).createIndex(
      { semesterId: 1, courseId: 1 },
      { name: 'v2CombinedClasses_sem_course' },
    ),
    db.collection(V2_COL.electiveBlocks).createIndex(
      { semesterId: 1, blockCode: 1 },
      { name: 'v2ElectiveBlocks_scope_unique', unique: true },
    ),
    db.collection(V2_COL.teachingAssignments).createIndex(
      { semesterId: 1, courseId: 1, sectionId: 1 },
      { name: 'v2TeachingAssignments_scope_unique', unique: true },
    ),
    db.collection(V2_COL.generationSessions).createIndex(
      { generationId: 1 },
      { name: 'v2GenSessions_generationId_unique', unique: true },
    ),
    db.collection(V2_COL.generationSessions).createIndex(
      { semesterId: 1, createdAt: -1 },
      { name: 'v2GenSessions_sem_created' },
    ),
    db.collection(V2_COL.generatedSchedules).createIndex(
      { generationId: 1, dayOfWeek: 1, startPeriodNo: 1 },
      { name: 'v2GenSchedules_gen_day_period' },
    ),
    db.collection(V2_COL.noveltyReservations).createIndex(
      { scopeKey: 1, structuralIdentity: 1 },
      { name: 'v2Novelty_scope_identity_unique', unique: true },
    ),
    db.collection(V2_COL.generationFailures).createIndex(
      { semesterId: 1, createdAt: -1 },
      { name: 'v2GenFailures_sem_created' },
    ),
  ]);

  indexesEnsured = true;
}
