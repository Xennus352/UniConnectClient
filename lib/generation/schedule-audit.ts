// ============================================================================
// lib/generation/schedule-audit.ts
//
// Server-generated audit trail for schedule mutations (published edits and
// draft edits alike). Every mutation path MUST write an audit record inside
// its mutation fence — a mutation that cannot record itself must not succeed.
//
// Records carry: who, when, what, before/after row state, force flag and
// force reason, outcome (SUCCESS/FAILED), and a correlation id. No passwords,
// tokens, or session material are stored.
// ============================================================================

export type AuditOperation =
  | 'MOVE'
  | 'SWAP'
  | 'SWAP_CELL'
  | 'CREATE'
  | 'UPDATE'
  | 'DELETE';

export interface AuditRecord {
  _id?: string;
  generationId: string;
  termId?: string | null;
  generationAttemptId?: string | null;
  actorUserId: string;
  actorName?: string | null;
  actorRole: string;
  operation: AuditOperation;
  affectedScheduleIds: string[];
  /** Rows before/after, or null for creations (before) / deletions (after). */
  before: unknown;
  after: unknown;
  force: boolean;
  forceReason?: string | null;
  outcome: 'SUCCESS' | 'FAILED';
  failureReason?: string | null;
  correlationId?: string | null;
  createdAt: Date;
}

export interface AuditInput {
  generationId: string;
  termId?: string | null;
  generationAttemptId?: string | null;
  actorUserId: string;
  actorName?: string | null;
  actorRole: string;
  operation: AuditOperation;
  affectedScheduleIds: string[];
  before: unknown;
  after: unknown;
  force: boolean;
  forceReason?: string | null;
  outcome: 'SUCCESS' | 'FAILED';
  failureReason?: string | null;
  correlationId?: string | null;
}

export const SCHEDULE_AUDIT_COLLECTION = 'scheduleAuditLogs';

/** Insert one audit record; THROWS on failure (callers treat it as fatal). */
export async function writeScheduleAudit(
  db: { collection(name: string): { insertOne(doc: unknown): Promise<unknown> } },
  input: AuditInput,
): Promise<void> {
  const record: AuditRecord = {
    ...input,
    correlationId: input.correlationId ?? crypto.randomUUID(),
    createdAt: new Date(),
  };
  await db.collection(SCHEDULE_AUDIT_COLLECTION).insertOne(record);
}

/** Best-effort audit helper that never throws — used only for FAILED outcomes. */
export async function tryWriteScheduleAudit(
  db: { collection(name: string): { insertOne(doc: unknown): Promise<unknown> } },
  input: AuditInput,
): Promise<boolean> {
  try {
    await writeScheduleAudit(db, input);
    return true;
  } catch {
    return false;
  }
}
