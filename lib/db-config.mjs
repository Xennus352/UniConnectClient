// ============================================================================
// lib/db-config.mjs
//
// Shared fail-closed database configuration guard.
//
// This file is intentionally plain ESM so the custom server (server.mjs) can
// import it directly under `node server.mjs` without a TypeScript loader. The
// Next.js application re-exports the same function from lib/mongo.ts.
// ============================================================================

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ ok: true } | { ok: false; message: string }}
 */
export function validateDbConfig(env = process.env) {
  const dbName = env.MONGODB_DB || 'uniconnect';
  const nodeEnv = env.NODE_ENV || 'development';

  // Production may use 'uniconnect' explicitly.
  if (nodeEnv === 'production' && dbName === 'uniconnect') {
    return { ok: true };
  }
  // Any non-production environment must explicitly opt in by setting
  // MONGODB_DB to something other than 'uniconnect'.
  if (!env.MONGODB_DB) {
    return {
      ok: false,
      message:
        'MONGODB_DB is not set. Refusing to connect: the default "uniconnect" ' +
        'database is reserved for production. Set MONGODB_DB to an explicit ' +
        'test/clone database name (e.g. "uniconnect_test" or "uniconnect_clone").',
    };
  }
  if (dbName === 'uniconnect') {
    return {
      ok: false,
      message:
        'MONGODB_DB=uniconnect in non-production environment. Refusing to connect: ' +
        'the "uniconnect" database is reserved for production.',
    };
  }
  return { ok: true };
}
