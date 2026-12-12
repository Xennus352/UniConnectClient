// ============================================================================
// lib/generation/mutation-lease.ts
//
// Generation-level mutation ownership for the standalone MongoDB deployment.
//
// Why this exists
// ---------------
// `draftRevision` alone cannot serialize manual schedule edits against publish:
// the revision bump and the schedule row write are separate documents, so a
// publisher could validate revision N while an editor is still writing a row.
//
// The generation document is the only single-document coordination point shared
// by every operation. Acquiring ownership is one conditional findOneAndUpdate:
//
//   • it either wins the lease or observes a live owner;
//   • it increments a monotonically increasing `mutationFence`;
//   • a manual edit also increments `draftRevision` at the same instant.
//
// Every write path must therefore acquire this lease before touching
// classSchedules, and publish must hold it while it validates and promotes.
//
// Standalone-Mongo limitation
// ---------------------------
// MongoDB cannot put a cross-collection condition on a classSchedules write.
// The protocol therefore uses three layers:
//
//   1. a live lease blocks other operations before they start;
//   2. a heartbeat renews the lease while the operation is running;
//   3. the owner re-checks the fence immediately before and after the write,
//      and a lost fence triggers the caller's compensating action.
//
// A process that was stopped between the final ownership check and the atomic
// schedule write can still issue that one write after takeover. The post-write
// fence check repairs it, and publish never validates without owning the lease.
// That residual window is documented in the Phase 2G.33 report; eliminating it
// completely would require either transactions or a row-level append-only
// mutation journal.
// ============================================================================

import type { Collection, Db, Document } from 'mongodb';
import type { GenerationDoc } from './worker.ts';

export const GENERATION_MUTATION_COLLECTIONS = {
  generationSessions: 'generationSessions',
} as const;

export type MutationKind = 'EDIT' | 'PUBLISH' | 'DELETE';

export const EDIT_MUTATION_LEASE_MS = 60_000;
export const PUBLISH_MUTATION_LEASE_MS = 5 * 60_000;
export const DELETE_MUTATION_LEASE_MS = 60_000;

type GenerationRecord = GenerationDoc & Document & {
  mutationLeaseOwner?: string | null;
  mutationLeaseKind?: MutationKind | null;
  mutationLeaseExpiresAt?: Date | null;
  mutationLeaseAcquiredAt?: Date | null;
  mutationFence?: number | null;
};

export type MutationAcquireResult =
  | { ok: true; lease: GenerationMutationLease; reentrant: boolean }
  | {
      ok: false;
      reason: 'not_found' | 'locked' | 'not_editable' | 'status';
      currentStatus?: string | null;
    };

export type MutationResult<T> =
  | { ok: true; value: T; fence: number }
  | {
      ok: false;
      reason: 'not_found' | 'locked' | 'not_editable' | 'status' | 'fence_lost';
      currentStatus?: string | null;
    };

export interface MutationLeaseOptions {
  generationId: string;
  kind: MutationKind;
  now?: Date;
  leaseMs?: number;
  /**
   * Owner token stored as `mutationLeaseOwner`. Defaults to a random UUID.
   * HTTP callers pass the caller's user id so ownership survives across
   * processes and can be re-verified by heartbeat/release.
   */
  owner?: string;
  /**
   * When set on an EDIT operation, join a live EDIT lease already owned by this
   * user instead of being rejected as locked. This is how an editor who holds
   * the UI lock ("Take Lock") can perform a mutation: the UI lock IS the EDIT
   * mutation lease. A joined lease is never released by the wrapper, because
   * the editor still owns the lock.
   */
  reentrantOwner?: string;
}

function leaseDuration(kind: MutationKind): number {
  switch (kind) {
    case 'PUBLISH':
      return PUBLISH_MUTATION_LEASE_MS;
    case 'DELETE':
      return DELETE_MUTATION_LEASE_MS;
    default:
      return EDIT_MUTATION_LEASE_MS;
  }
}

function statusFilter(kind: MutationKind): Record<string, unknown> {
  switch (kind) {
    case 'PUBLISH':
      // A PUBLISHED generation can still need crash-repair of confirmation,
      // demotion, and lobby completion, so idempotent publish retries may own it.
      return { status: { $in: ['COMPLETED', 'PUBLISHED'] } };
    case 'DELETE':
      return { status: { $in: ['PENDING', 'FAILED', 'COMPLETED'] } };
    default:
      // EDIT lease: a COMPLETED draft — or the live PUBLISHED timetable, which
      // is editable in place and goes live for every viewer immediately.
      return { status: { $in: ['COMPLETED', 'PUBLISHED'] } };
  }
}

interface LeaseState {
  generationId: string;
  token: string;
  fence: number;
  kind: MutationKind;
  expiresAt: Date;
  document: GenerationDoc;
  lost: boolean;
}

export class GenerationMutationLease {
  private state: LeaseState;
  private readonly generations: Collection<GenerationRecord>;

  constructor(db: Db, state: LeaseState) {
    this.generations = db.collection<GenerationRecord>(
      GENERATION_MUTATION_COLLECTIONS.generationSessions,
    );
    this.state = state;
  }

  get generationId(): string {
    return this.state.generationId;
  }

  get token(): string {
    return this.state.token;
  }

  get fence(): number {
    return this.state.fence;
  }

  get kind(): MutationKind {
    return this.state.kind;
  }

  get expiresAt(): Date {
    return this.state.expiresAt;
  }

  /** Snapshot of the generation taken at acquisition. */
  get generation(): GenerationDoc {
    return this.state.document;
  }

  get isLost(): boolean {
    return this.state.lost;
  }

  markLost(): void {
    this.state.lost = true;
  }

  /**
   * A real conditional read/write check: the caller must still own the exact
   * fence and the lease must not have expired.
   */
  async assertOwned(now = new Date()): Promise<boolean> {
    if (this.state.lost) return false;
    const owned = await this.generations.findOne(
      {
        _id: this.state.generationId,
        mutationLeaseOwner: this.state.token,
        mutationFence: this.state.fence,
        mutationLeaseExpiresAt: { $gt: now },
      },
      { projection: { _id: 1 } },
    );
    if (!owned) this.state.lost = true;
    return !!owned;
  }

  /** Extend the lease only while this exact fence is still the owner. */
  async renew(leaseMs = leaseDuration(this.state.kind), now = new Date()): Promise<boolean> {
    if (this.state.lost) return false;
    const expiresAt = new Date(now.getTime() + leaseMs);
    const renewed = await this.generations.findOneAndUpdate(
      {
        _id: this.state.generationId,
        mutationLeaseOwner: this.state.token,
        mutationFence: this.state.fence,
        mutationLeaseExpiresAt: { $gt: now },
      },
      { $set: { mutationLeaseExpiresAt: expiresAt } },
      { returnDocument: 'after', projection: { _id: 1 } },
    );
    if (!renewed) {
      this.state.lost = true;
      return false;
    }
    this.state.expiresAt = expiresAt;
    return true;
  }

  /** Release only this exact fence; a stale owner can never clear a new owner. */
  async release(): Promise<boolean> {
    const released = await this.generations.updateOne(
      {
        _id: this.state.generationId,
        mutationLeaseOwner: this.state.token,
        mutationFence: this.state.fence,
      },
      {
        $set: {
          mutationLeaseOwner: null,
          mutationLeaseKind: null,
          mutationLeaseExpiresAt: null,
        },
      },
    );
    return released.modifiedCount > 0;
  }
}

/**
 * Acquire the generation mutation lease.
 *
 * The conditional update is the only serialization point. A second caller sees
 * a live owner and is rejected immediately (the HTTP layer returns 409 rather
 * than waiting, so a request cannot occupy a worker indefinitely).
 */
export async function acquireGenerationMutationLease(
  db: Db,
  options: MutationLeaseOptions,
): Promise<MutationAcquireResult> {
  const now = options.now ?? new Date();
  const leaseMs = options.leaseMs ?? leaseDuration(options.kind);
  const token = options.owner ?? crypto.randomUUID();
  const generations = db.collection<GenerationRecord>(
    GENERATION_MUTATION_COLLECTIONS.generationSessions,
  );

  const increment: Record<string, number> = { mutationFence: 1 };
  if (options.kind === 'EDIT') increment.draftRevision = 1;

  // Reentrant EDIT: the UI "Take Lock" action IS an EDIT mutation lease. When
  // that same user performs a mutation, it must join its own live lease rather
  // than be rejected by it. The conditional update is still ownership-checked:
  // only the exact owner of a live EDIT lease can join, and the fence still
  // advances so stale handles are invalidated.
  if (options.kind === 'EDIT' && options.reentrantOwner) {
    const joined = await generations.findOneAndUpdate(
      {
        _id: options.generationId,
        ...statusFilter('EDIT'),
        mutationLeaseOwner: options.reentrantOwner,
        mutationLeaseKind: 'EDIT',
        mutationLeaseExpiresAt: { $gt: now },
      },
      {
        $set: {
          mutationLeaseExpiresAt: new Date(now.getTime() + leaseMs),
          editedAfterPersistence: true,
          draftEditedAt: now,
        },
        $inc: increment,
      },
      { returnDocument: 'after' },
    );
    if (joined) {
      const fence =
        typeof (joined as GenerationRecord).mutationFence === 'number'
          ? (joined as GenerationRecord).mutationFence!
          : 1;
      return {
        ok: true,
        reentrant: true,
        lease: new GenerationMutationLease(db, {
          generationId: options.generationId,
          token: options.reentrantOwner,
          fence,
          kind: 'EDIT',
          expiresAt: new Date(now.getTime() + leaseMs),
          document: joined as GenerationDoc,
          lost: false,
        }),
      };
    }
  }

  const doc = await generations.findOneAndUpdate(
    {
      _id: options.generationId,
      ...statusFilter(options.kind),
      $or: [
        { mutationLeaseOwner: null },
        { mutationLeaseOwner: { $exists: false } },
        { mutationLeaseExpiresAt: { $lt: now } },
      ],
    },
    {
      $set: {
        mutationLeaseOwner: token,
        mutationLeaseKind: options.kind,
        mutationLeaseExpiresAt: new Date(now.getTime() + leaseMs),
        mutationLeaseAcquiredAt: now,
        ...(options.kind === 'EDIT'
          ? {
              editedAfterPersistence: true,
              draftEditedAt: now,
            }
          : {}),
      },
      $inc: increment,
    },
    { returnDocument: 'after' },
  );

  if (doc) {
    const fence =
      typeof (doc as GenerationRecord).mutationFence === 'number'
        ? (doc as GenerationRecord).mutationFence!
        : 1;
    return {
      ok: true,
      reentrant: false,
      lease: new GenerationMutationLease(db, {
        generationId: options.generationId,
        token,
        fence,
        kind: options.kind,
        expiresAt: new Date(now.getTime() + leaseMs),
        document: doc as GenerationDoc,
        lost: false,
      }),
    };
  }

  const current = await generations.findOne(
    { _id: options.generationId },
    { projection: { status: 1 } },
  );
  if (!current) return { ok: false, reason: 'not_found' };
  if (options.kind === 'EDIT' && current.status !== 'COMPLETED' && current.status !== 'PUBLISHED') {
    return { ok: false, reason: 'not_editable', currentStatus: current.status };
  }
  if (
    options.kind === 'PUBLISH' &&
    current.status !== 'COMPLETED' &&
    current.status !== 'PUBLISHED'
  ) {
    return { ok: false, reason: 'status', currentStatus: current.status };
  }
  if (
    options.kind === 'DELETE' &&
    current.status !== 'PENDING' &&
    current.status !== 'FAILED' &&
    current.status !== 'COMPLETED'
  ) {
    return { ok: false, reason: 'status', currentStatus: current.status };
  }
  return { ok: false, reason: 'locked', currentStatus: current.status };
}

export interface MutationExecutionOptions {
  heartbeatMs?: number;
  /** Renewal duration; defaults to the acquisition lease duration. */
  leaseMs?: number;
}

/**
 * Run a callback while owning the generation mutation lease.
 *
 * Contract:
 *   • `run` must perform its schedule writes only after `lease.assertOwned()`.
 *   • `compensate` must undo any partial write if the callback throws or the
 *     fence is lost. It must be idempotent and fence-scoped; it is never called
 *     on a clean success.
 *   • A thrown callback error is propagated after compensation.
 */
export async function withGenerationMutation<T>(
  db: Db,
  options: MutationLeaseOptions,
  run: (lease: GenerationMutationLease) => Promise<T>,
  compensate?: (lease: GenerationMutationLease) => Promise<void>,
  execution: MutationExecutionOptions = {},
): Promise<MutationResult<T>> {
  const acquired = await acquireGenerationMutationLease(db, options);
  if (!acquired.ok) {
    return {
      ok: false,
      reason: acquired.reason,
      currentStatus: acquired.currentStatus,
    };
  }

  const lease = acquired.lease;
  const reentrant = acquired.reentrant;
  const leaseMs = execution.leaseMs ?? leaseDuration(options.kind);
  const heartbeatMs = execution.heartbeatMs ?? Math.max(1_000, Math.floor(leaseMs / 3));

  const loseLease = () => {
    lease.markLost();
  };

  const heartbeat = setInterval(() => {
    void lease.renew(leaseMs).then((ok) => {
      if (!ok) loseLease();
    }).catch(loseLease);
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    if (!(await lease.assertOwned())) {
      loseLease();
      if (compensate) await compensate(lease).catch(() => undefined);
      return { ok: false, reason: 'fence_lost' };
    }

    let value: T;
    try {
      value = await run(lease);
    } catch (error) {
      // A thrown callback may have written before failing. Always run the
      // caller's fence-scoped compensation; it is a no-op when nothing was
      // written and can never delete a newer owner's row.
      if (compensate) await compensate(lease).catch(() => undefined);
      throw error;
    }

    if (lease.isLost || !(await lease.assertOwned())) {
      if (compensate) await compensate(lease).catch(() => undefined);
      return { ok: false, reason: 'fence_lost' };
    }

    return { ok: true, value, fence: lease.fence };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    // A joined lease is the user's editing lock; finishing one mutation must
    // not drop the lock they still hold in the UI.
    if (!reentrant) await lease.release().catch(() => undefined);
  }
}

/** True when a live operation currently owns the generation mutation lease. */
export async function isGenerationMutationLocked(
  db: Db,
  generationId: string,
  now = new Date(),
): Promise<boolean> {
  const doc = await db
    .collection<GenerationRecord>(GENERATION_MUTATION_COLLECTIONS.generationSessions)
    .findOne(
      {
        _id: generationId,
        mutationLeaseOwner: { $ne: null },
        mutationLeaseExpiresAt: { $gt: now },
      },
      { projection: { _id: 1 } },
    );
  return !!doc;
}

/** Read the current fence/revision without acquiring ownership. */
export async function readGenerationMutationState(
  db: Db,
  generationId: string,
): Promise<{
  found: boolean;
  status?: string | null;
  fence: number;
  revision: number;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
}> {
  const doc = await db
    .collection<GenerationRecord>(GENERATION_MUTATION_COLLECTIONS.generationSessions)
    .findOne({ _id: generationId });
  if (!doc) {
    return {
      found: false,
      fence: 0,
      revision: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
    };
  }
  return {
    found: true,
    status: doc.status ?? null,
    fence: typeof doc.mutationFence === 'number' ? doc.mutationFence : 0,
    revision: typeof doc.draftRevision === 'number' ? doc.draftRevision : 0,
    leaseOwner: doc.mutationLeaseOwner ?? null,
    leaseExpiresAt: doc.mutationLeaseExpiresAt ?? null,
  };
}
