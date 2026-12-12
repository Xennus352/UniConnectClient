// ============================================================================
// MongoDB persistence port for the GenerationWorker.
//
// Thin adapter that binds the standalone-safe MongoGenerationRepository to the
// application's shared Mongo client. All fencing/promotion logic lives in
// mongo-repository.ts so it can be integration-tested against an isolated
// database without importing `server-only`.
// ============================================================================

import { getDb } from '@/lib/mongo';
import { MongoGenerationRepository } from './mongo-repository.ts';

export class MongoPersistencePort extends MongoGenerationRepository {
  constructor() {
    super(getDb());
  }
}
