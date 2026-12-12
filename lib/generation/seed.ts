// ============================================================================
// lib/generation/seed.ts
//
// Cryptographically secure 32-bit seed generation and deterministic attempt
// seed derivation for timetable generations.
//
// Design invariants:
//   • New generations receive a fresh uint32 seed from node:crypto randomBytes.
//   • Retries reuse the persisted seed on the generation document.
//   • Attempt seeds are derived via 32-bit avalanche mixing (no IEEE-754 float
//     overflow like the legacy `acc * 31 + charCodeAt` UUID hash).
//   • Legacy generations without a persisted seed can be assigned one safely
//     once via MongoGenerationRepository.ensureGenerationSeed (never overwriting
//     an existing seed).
// ============================================================================

import { createHash, randomBytes } from 'node:crypto';

/** Generate a cryptographically secure unsigned 32-bit integer seed. */
export function generateCryptoSeed(): number {
  return randomBytes(4).readUInt32BE(0) >>> 0;
}

/** Validate that a value is a well-defined unsigned 32-bit integer seed. */
export function isValidSeed(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 0xffffffff
  );
}

/**
 * 32-bit MurmurHash3 finalizer avalanche mix.
 * Ensures even adjacent seeds (e.g. 0, 1, 2) or adjacent attempt indices
 * produce independent, uniformly distributed 32-bit RNG seeds.
 */
export function mixSeed32(seed: number, salt: number): number {
  let h = ((seed >>> 0) ^ Math.imul((salt >>> 0) + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** Derive a deterministic 32-bit seed for a specific solver attempt index. */
export function deriveAttemptSeed(generationSeed: number, attemptIndex: number): number {
  return mixSeed32(generationSeed >>> 0, (attemptIndex + 1) >>> 0);
}

/**
 * Deterministic SHA-256 fallback seed from generationId.
 * Used only when a persistence port does not support `ensureGenerationSeed`
 * (e.g. in-memory unit-test fakes). Never overflows IEEE-754 precision.
 */
export function deriveLegacySeedFromId(generationId: string): number {
  return createHash('sha256').update(generationId, 'utf8').digest().readUInt32BE(0) >>> 0;
}
