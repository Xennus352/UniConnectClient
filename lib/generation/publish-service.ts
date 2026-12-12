// ============================================================================
// lib/generation/publish-service.ts
//
// Real publish pipeline for a COMPLETED, attempt-fenced timetable draft.
//
// Standalone MongoDB has no multi-document transactions, so the sequencing is
// deliberately crash-repairable:
//
//   1. acquire a term-scoped publish lock (single-document lease)
//   2. load a fresh publish context and validate it
//   3. atomically promote the target generation COMPLETED → PUBLISHED, fenced
//      on the generation attempt and the draft revision that was validated
//   4. confirm the attempt's schedule rows
//   5. demote any previous PUBLISHED generation in the term to COMPLETED
//   6. complete the timetable lobby
//
// Steps 4-6 are idempotent. A retry after a crash between 3 and 6 sees the
// generation already PUBLISHED and finishes the remaining work instead of
// failing forever. If the draft changes after validation, promotion misses the
// revision fence and the request is retried with a fresh snapshot.
// ============================================================================

import type { Db, Document } from 'mongodb';
import type { GenerationDoc } from './worker.ts';
import {
  checkPublishAuthorization,
  validatePublish,
  type PublishValidationIssue,
} from './publish-validation.ts';
import { loadPublishContext } from './publish-loader.ts';
import { acquireGenerationMutationLease } from './mutation-lease.ts';

export const PUBLISH_COLLECTIONS = {
  generationSessions: 'generationSessions',
  classSchedules: 'classSchedules',
  timetableLobbies: 'timetableLobbies',
  timetableLobbyMembers: 'timetableLobbyMembers',
  timetableLocks: 'timetableLocks',
} as const;

export const PUBLISH_LOCK_DURATION_MS = 5 * 60 * 1000;

type GenerationRecord = GenerationDoc & Document;

interface PublishLockDoc extends Document {
  _id: string;
  kind: 'PUBLISH';
  termId: string;
  generationId: string;
  ownerToken: string;
  acquiredAt: Date;
  expiresAt: Date;
}

interface LobbyRecord extends Document {
  _id: string;
  generationId?: string | null;
  memberIds?: string[] | null;
  status?: string | null;
}

interface LobbyMemberRecord extends Document {
  _id: string;
  lobbyId: string;
  staffId: string;
}

export interface PublishActor {
  role: string;
  staffId: string | null;
}

export type PublishFailureStatus =
  | 'not_found'
  | 'forbidden'
  | 'conflict'
  | 'validation_failed'
  | 'lock_unavailable'
  | 'race_lost'
  | 'error';

export type PublishResult =
  | {
      ok: true;
      generationId: string;
      publishedAt: Date;
      alreadyPublished: boolean;
      confirmedSchedules: number;
      demotedGenerations: number;
      completedLobbies: number;
    }
  | {
      ok: false;
      status: PublishFailureStatus;
      message: string;
      issues?: PublishValidationIssue[];
    };

export interface PublishOptions {
  generationId: string;
  actor: PublishActor;
  now?: Date;
}

async function loadLobbyMemberIds(db: Db, generationId: string): Promise<string[]> {
  const lobbies = await db
    .collection<LobbyRecord>(PUBLISH_COLLECTIONS.timetableLobbies)
    .find({ generationId }, { projection: { memberIds: 1 } })
    .toArray();

  const ids = new Set<string>();
  for (const lobby of lobbies) {
    for (const id of lobby.memberIds ?? []) {
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  // The dedicated member collection is currently empty in the clone, but keep
  // it as a compatibility fallback for deployments that still use it.
  if (lobbies.length > 0) {
    const lobbyIds = lobbies.map((lobby) => lobby._id);
    const rows = await db
      .collection<LobbyMemberRecord>(PUBLISH_COLLECTIONS.timetableLobbyMembers)
      .find({ lobbyId: { $in: lobbyIds } })
      .toArray();
    for (const row of rows) if (row.staffId) ids.add(row.staffId);
  }
  return [...ids];
}

function lockIdFor(termId: string): string {
  return `publish:${termId}`;
}

/**
 * Acquire the term publish lease. Returns null when another publish owns a live
 * lease. Expired leases are stolen with a conditional replace, so a crashed
 * publisher cannot block the term forever.
 */
async function acquirePublishLock(
  db: Db,
  params: { termId: string; generationId: string; now: Date },
): Promise<string | null> {
  const locks = db.collection<PublishLockDoc>(PUBLISH_COLLECTIONS.timetableLocks);
  const _id = lockIdFor(params.termId);
  const ownerToken = crypto.randomUUID();
  const expiresAt = new Date(params.now.getTime() + PUBLISH_LOCK_DURATION_MS);
  const doc: PublishLockDoc = {
    _id,
    kind: 'PUBLISH',
    termId: params.termId,
    generationId: params.generationId,
    ownerToken,
    acquiredAt: params.now,
    expiresAt,
  };

  try {
    await locks.insertOne(doc);
    return ownerToken;
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code !== 11000) throw error;
  }

  const stolen = await locks.findOneAndUpdate(
    { _id, expiresAt: { $lt: params.now } },
    {
      $set: {
        kind: 'PUBLISH',
        termId: params.termId,
        generationId: params.generationId,
        ownerToken,
        acquiredAt: params.now,
        expiresAt,
      },
    },
    { returnDocument: 'after', projection: { _id: 1 } },
  );
  return stolen ? ownerToken : null;
}

async function releasePublishLock(
  db: Db,
  params: { termId: string; ownerToken: string },
): Promise<void> {
  await db
    .collection<PublishLockDoc>(PUBLISH_COLLECTIONS.timetableLocks)
    .deleteOne({ _id: lockIdFor(params.termId), ownerToken: params.ownerToken });
}

async function confirmSchedules(
  db: Db,
  generation: GenerationDoc,
): Promise<number> {
  const filter: Record<string, unknown> = { generationId: generation._id };
  if (generation.generationAttemptId) {
    filter.generationAttemptId = generation.generationAttemptId;
  }
  const result = await db
    .collection(PUBLISH_COLLECTIONS.classSchedules)
    .updateMany(
      { ...filter, scheduleStatus: { $ne: 'CANCELLED' } },
      { $set: { scheduleStatus: 'CONFIRMED' } },
    );
  return result.modifiedCount;
}

async function demoteOtherPublished(
  db: Db,
  params: { termId: string; generationId: string; now: Date },
): Promise<number> {
  const result = await db
    .collection<GenerationRecord>(PUBLISH_COLLECTIONS.generationSessions)
    .updateMany(
      {
        termId: params.termId,
        status: 'PUBLISHED',
        _id: { $ne: params.generationId },
      },
      {
        $set: {
          status: 'COMPLETED',
          // Keep publishedAt as historical audit metadata; status is authority.
          lastError: null,
        },
      },
    );
  return result.modifiedCount;
}

async function completeLobbies(db: Db, generationId: string, now: Date): Promise<number> {
  const result = await db
    .collection<LobbyRecord>(PUBLISH_COLLECTIONS.timetableLobbies)
    .updateMany(
      { generationId, status: { $ne: 'CANCELLED' } },
      { $set: { status: 'COMPLETED', updatedAt: now } },
    );
  return result.modifiedCount;
}

function revisionFilter(revision: number): Record<string, unknown> {
  if (revision <= 0) {
    return { $or: [{ draftRevision: { $exists: false } }, { draftRevision: null }, { draftRevision: 0 }] };
  }
  return { draftRevision: revision };
}

/**
 * Publish one generation.
 *
 * Validation runs before the single-document status promotion. Schedule
 * confirmation, previous-published demotion, and lobby completion run after it
 * and are retry-safe.
 */
export async function publishGeneration(
  db: Db,
  options: PublishOptions,
): Promise<PublishResult> {
  const now = options.now ?? new Date();
  const generations = db.collection<GenerationRecord>(
    PUBLISH_COLLECTIONS.generationSessions,
  );

  const initial = await generations.findOne({ _id: options.generationId });
  if (!initial) {
    return { ok: false, status: 'not_found', message: 'Generation not found' };
  }

  const lobbyMemberIds = await loadLobbyMemberIds(db, initial._id);
  const authorization = checkPublishAuthorization({
    role: options.actor.role,
    staffId: options.actor.staffId,
    generation: initial,
    lobbyMemberIds,
  });
  if (!authorization.ok) {
    return { ok: false, status: 'forbidden', message: authorization.reason };
  }

  if (initial.status !== 'COMPLETED' && initial.status !== 'PUBLISHED') {
    return {
      ok: false,
      status: 'conflict',
      message: `Generation has status '${initial.status}', expected 'COMPLETED'`,
    };
  }

  const ownerToken = await acquirePublishLock(db, {
    termId: initial.termId,
    generationId: initial._id,
    now,
  });
  if (!ownerToken) {
    return {
      ok: false,
      status: 'lock_unavailable',
      message: 'Another timetable publish is in progress for this term; retry shortly',
    };
  }

  // Publish must own the generation before it reads/validates schedule rows.
  // This is what makes manual edits and publish mutually exclusive: an editor
  // cannot increment draftRevision while validation is running.
  const mutation = await acquireGenerationMutationLease(db, {
    generationId: options.generationId,
    kind: 'PUBLISH',
    now,
  });
  if (!mutation.ok) {
    await releasePublishLock(db, {
      termId: initial.termId,
      ownerToken,
    }).catch(() => undefined);
    return {
      ok: false,
      status: 'lock_unavailable',
      message:
        mutation.reason === 'not_found'
          ? 'Generation not found'
          : 'The timetable draft is being edited; retry publish shortly',
    };
  }
  const generationLease = mutation.lease;

  try {
    if (!(await generationLease.assertOwned())) {
      return {
        ok: false,
        status: 'race_lost',
        message: 'Publish lost generation ownership before validation; retry',
      };
    }

    const generation = await generations.findOne({ _id: options.generationId });
    if (!generation) {
      return { ok: false, status: 'not_found', message: 'Generation not found' };
    }
    if (generation.status !== 'COMPLETED' && generation.status !== 'PUBLISHED') {
      return {
        ok: false,
        status: 'conflict',
        message: `Generation has status '${generation.status}', expected 'COMPLETED'`,
      };
    }

    if (generation.status === 'COMPLETED') {
      const context = await loadPublishContext(db, generation);
      const validation = validatePublish(context);
      if (!validation.ok) {
        return {
          ok: false,
          status: 'validation_failed',
          message: 'Timetable draft failed publish validation',
          issues: validation.issues,
        };
      }

      const revision = generation.draftRevision ?? 0;
      if (!(await generationLease.assertOwned())) {
        return {
          ok: false,
          status: 'race_lost',
          message: 'Publish lost generation ownership while validating; retry',
        };
      }
      const promoted = await generations.findOneAndUpdate(
        {
          _id: generation._id,
          status: 'COMPLETED',
          generationAttemptId: generation.generationAttemptId,
          mutationLeaseOwner: generationLease.token,
          mutationFence: generationLease.fence,
          ...revisionFilter(revision),
        },
        {
          $set: {
            status: 'PUBLISHED',
            publishedAt: now,
            jobState: 'COMPLETED',
            lastError: null,
          },
        },
        { returnDocument: 'after' },
      );

      if (!promoted) {
        const after = await generations.findOne({ _id: generation._id });
        if (after?.status === 'PUBLISHED') {
          // Another request promoted it between our validation and write.
        } else if (after?.status === 'COMPLETED' && (after.draftRevision ?? 0) !== revision) {
          return {
            ok: false,
            status: 'race_lost',
            message: 'The draft changed while it was being published; retry',
          };
        } else {
          return {
            ok: false,
            status: 'conflict',
            message: `Generation status changed to '${after?.status ?? 'missing'}' during publish`,
          };
        }
      }
    }

    const published = await generations.findOne({ _id: generation._id });
    if (!published || published.status !== 'PUBLISHED') {
      return {
        ok: false,
        status: 'error',
        message: 'Generation promotion did not persist',
      };
    }

    const confirmedSchedules = await confirmSchedules(db, published);
    const demotedGenerations = await demoteOtherPublished(db, {
      termId: published.termId,
      generationId: published._id,
      now,
    });
    const completedLobbies = await completeLobbies(db, published._id, now);

    return {
      ok: true,
      generationId: published._id,
      publishedAt: now,
      alreadyPublished: initial.status === 'PUBLISHED',
      confirmedSchedules,
      demotedGenerations,
      completedLobbies,
    };
  } finally {
    await generationLease.release().catch(() => undefined);
    await releasePublishLock(db, {
      termId: initial.termId,
      ownerToken,
    }).catch(() => undefined);
  }
}
