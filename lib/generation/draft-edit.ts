// ============================================================================
// lib/generation/draft-edit.ts
//
// RETIRED in Phase 2G.33.
//
// Manual schedule edits used to call `markDraftEdited()` after writing the row.
// That made the revision bump and the row write two independent operations and
// allowed publish to validate revision N while an edit was still in flight.
//
// All edits now acquire the generation mutation lease in
// `lib/generation/mutation-lease.ts`; lease acquisition increments both
// `mutationFence` and `draftRevision` atomically on the generation document.
// Publishing holds the same lease while it validates and promotes.
//
// This module remains only for type compatibility with older tests/scripts.
// It deliberately exports no revision-bumping function.
// ============================================================================

import type { Collection, Document } from 'mongodb';

export type DraftGenerationDoc = Document & { _id: string };
export type DraftGenerationCollection = Collection<DraftGenerationDoc>;

export interface DraftEditResult {
  ok: boolean;
  reason?: 'not_found' | 'not_editable' | 'published' | 'fence_lost';
}

export const DRAFT_EDIT_PROTOCOL = 'generation-mutation-lease' as const;
