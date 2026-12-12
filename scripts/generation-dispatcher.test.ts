// ============================================================================
// scripts/generation-dispatcher.test.ts
//
// Tests for the dispatcher database authorization logic.
//
// Pure function tests for isDispatcherAuthorized. loadDispatcherAuthConfig is
// tested with a mocked process.exit for error paths.
//
// No database connection required.
//
// Run with:
//   node --experimental-transform-types --no-warnings scripts/generation-dispatcher.test.ts
// ============================================================================

import {
  isDispatcherAuthorized,
  loadDispatcherAuthConfig,
} from './generation-dispatcher.ts';

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) passes++;
  else {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}

function assertEqual(actual: unknown, expected: unknown, msg: string): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
  );
}

const ORIGINAL_MODE = process.env.GENERATION_DISPATCHER_MODE;
const ORIGINAL_ALLOWED_DBS = process.env.GENERATION_DISPATCHER_ALLOWED_DBS;

function restoreEnv(): void {
  if (ORIGINAL_MODE === undefined) {
    delete process.env.GENERATION_DISPATCHER_MODE;
  } else {
    process.env.GENERATION_DISPATCHER_MODE = ORIGINAL_MODE;
  }
  if (ORIGINAL_ALLOWED_DBS === undefined) {
    delete process.env.GENERATION_DISPATCHER_ALLOWED_DBS;
  } else {
    process.env.GENERATION_DISPATCHER_ALLOWED_DBS = ORIGINAL_ALLOWED_DBS;
  }
}

// ---------------------------------------------------------------------------
// isDispatcherAuthorized tests (pure function, no env vars)
// ---------------------------------------------------------------------------

function testIsDispatcherAuthorizedTestModeIsolatedDb(): void {
  const config = { mode: 'test' as const, allowedDbs: [] };
  const result = isDispatcherAuthorized(config, 'uniconnect_phase2g36_test_dispatcher');
  assert(result.authorized === true, 'isolated test db allowed in test mode');
  assert(result.reason === 'isolated_test_database', 'correct reason');
}

function testIsDispatcherAuthorizedTestModeNonIsolatedDb(): void {
  const config = { mode: 'test' as const, allowedDbs: [] };
  const result = isDispatcherAuthorized(config, 'uniconnect_clone');
  assert(result.authorized === false, 'non-isolated db denied in test mode');
  assert(result.reason === 'non_isolated_database_in_test_mode', 'correct reason');
}

function testIsDispatcherAuthorizedLiveModeExactMatch(): void {
  const config = { mode: 'live' as const, allowedDbs: ['uniconnect_clone'] };
  const result = isDispatcherAuthorized(config, 'uniconnect_clone');
  assert(result.authorized === true, 'uniconnect_clone allowed in live mode');
  assert(result.reason === 'explicit_allowlist', 'correct reason');
}

function testIsDispatcherAuthorizedLiveModeWrongDb(): void {
  const config = { mode: 'live' as const, allowedDbs: ['uniconnect_clone'] };
  const result = isDispatcherAuthorized(config, 'other_database');
  assert(result.authorized === false, 'wrong db denied');
  assert(result.reason === 'database_not_in_allowlist', 'correct reason');
}

function testIsDispatcherAuthorizedLiveModeSimilarDb(): void {
  const config = { mode: 'live' as const, allowedDbs: ['uniconnect_clone'] };
  const result = isDispatcherAuthorized(config, 'uniconnect_clone_backup');
  assert(result.authorized === false, 'similar db denied');
  assert(result.reason === 'database_not_in_allowlist', 'correct reason');

  const result2 = isDispatcherAuthorized(config, 'uniconnect');
  assert(result2.authorized === false, 'uniconnect denied');
}

function testIsDispatcherAuthorizedLiveModeWildcardNoMatch(): void {
  const config = { mode: 'live' as const, allowedDbs: ['uniconnect*'] };
  const result = isDispatcherAuthorized(config, 'uniconnect_clone');
  assert(result.authorized === false, 'wildcard pattern treated literally, no match');
}

function testIsDispatcherAuthorizedLiveModeMultipleDbs(): void {
  const config = {
    mode: 'live' as const,
    allowedDbs: ['uniconnect_clone', 'uniconnect_phase2g36_test_dispatcher'],
  };
  assert(isDispatcherAuthorized(config, 'uniconnect_clone').authorized === true, 'first allowed');
  assert(isDispatcherAuthorized(config, 'uniconnect_phase2g36_test_dispatcher').authorized === true, 'second allowed');
  assert(isDispatcherAuthorized(config, 'other_db').authorized === false, 'non-allowlisted denied');
}

// ---------------------------------------------------------------------------
// loadDispatcherAuthConfig tests (loadDispatcherAuthConfig throws Errors)
// ---------------------------------------------------------------------------

function testLoadConfigMissingMode(): void {
  restoreEnv();
  delete process.env.GENERATION_DISPATCHER_MODE;
  delete process.env.GENERATION_DISPATCHER_ALLOWED_DBS;

  let threw = false;
  try {
    loadDispatcherAuthConfig();
  } catch (error) {
    threw = true;
    assert((error as Error).message.includes('GENERATION_DISPATCHER_MODE'), 'error message mentions mode');
  }
  assert(threw, 'missing mode throws');
  restoreEnv();
}

function testLoadConfigInvalidMode(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'invalid';
  delete process.env.GENERATION_DISPATCHER_ALLOWED_DBS;

  let threw = false;
  try {
    loadDispatcherAuthConfig();
  } catch (error) {
    threw = true;
    assert((error as Error).message.includes('Invalid GENERATION_DISPATCHER_MODE'), 'error message mentions invalid mode');
  }
  assert(threw, 'invalid mode throws');
  restoreEnv();
}

function testLoadConfigLiveModeEmptyAllowlist(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'live';
  process.env.GENERATION_DISPATCHER_ALLOWED_DBS = '';

  let threw = false;
  try {
    loadDispatcherAuthConfig();
  } catch (error) {
    threw = true;
    assert((error as Error).message.includes('ALLOWED_DBS'), 'error message mentions ALLOWED_DBS');
  }
  assert(threw, 'live mode with empty allowlist throws');
  restoreEnv();
}

function testLoadConfigLiveModeValid(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'live';
  process.env.GENERATION_DISPATCHER_ALLOWED_DBS = 'uniconnect_clone';

  const config = loadDispatcherAuthConfig();
  assertEqual(config.mode, 'live', 'mode parsed');
  assertEqual(config.allowedDbs, ['uniconnect_clone'], 'allowlist parsed');
  restoreEnv();
}

function testLoadConfigTestModeValid(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'test';
  delete process.env.GENERATION_DISPATCHER_ALLOWED_DBS;

  const config = loadDispatcherAuthConfig();
  assertEqual(config.mode, 'test', 'mode parsed');
  assertEqual(config.allowedDbs, [], 'allowlist empty');
  restoreEnv();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  testDefaultDenyIsolated();
  testUniconnectCloneWithoutOptInTestMode();
  testUniconnectCloneWithExactOptIn();
  testWrongDatabaseName();
  testSimilarDatabaseName();
  testEmptyAllowlistLiveMode();
  testWildcardAttempts();
  testMalformedConfiguration();
  testIsolatedTestDatabase();
  testProductionDatabaseRefusal();
  testLiveModeMultipleDatabases();

  // isDispatcherAuthorized pure function tests
  testIsDispatcherAuthorizedTestModeIsolatedDb();
  testIsDispatcherAuthorizedTestModeNonIsolatedDb();
  testIsDispatcherAuthorizedLiveModeExactMatch();
  testIsDispatcherAuthorizedLiveModeWrongDb();
  testIsDispatcherAuthorizedLiveModeSimilarDb();
  testIsDispatcherAuthorizedLiveModeWildcardNoMatch();
  testIsDispatcherAuthorizedLiveModeMultipleDbs();

  // loadDispatcherAuthConfig tests
  testLoadConfigMissingMode();
  testLoadConfigInvalidMode();
  testLoadConfigLiveModeEmptyAllowlist();
  testLoadConfigLiveModeValid();
  testLoadConfigTestModeValid();

  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures > 0) process.exitCode = 1;
}

// Test wrapper functions that handle env restore
function testDefaultDenyIsolated(): void {
  restoreEnv();
  delete process.env.GENERATION_DISPATCHER_MODE;
  delete process.env.GENERATION_DISPATCHER_ALLOWED_DBS;

  let threw = false;
  try {
    loadDispatcherAuthConfig();
  } catch (error) {
    threw = true;
    assert((error as Error).message.includes('GENERATION_DISPATCHER_MODE'), 'error message mentions mode');
  }
  assert(threw, 'default deny: missing mode throws');
  restoreEnv();
}

function testUniconnectCloneWithoutOptInTestMode(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'test';
  delete process.env.GENERATION_DISPATCHER_ALLOWED_DBS;

  const config = loadDispatcherAuthConfig();
  const result = isDispatcherAuthorized(config, 'uniconnect_clone');
  assert(result.authorized === false, 'uniconnect_clone denied in test mode');
  assert(result.reason === 'non_isolated_database_in_test_mode', 'correct denial reason');
  restoreEnv();
}

function testUniconnectCloneWithExactOptIn(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'live';
  process.env.GENERATION_DISPATCHER_ALLOWED_DBS = 'uniconnect_clone';

  const config = loadDispatcherAuthConfig();
  const result = isDispatcherAuthorized(config, 'uniconnect_clone');
  assert(result.authorized === true, 'uniconnect_clone allowed with exact opt-in');
  assert(result.reason === 'explicit_allowlist', 'correct authorization reason');
  restoreEnv();
}

function testWrongDatabaseName(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'live';
  process.env.GENERATION_DISPATCHER_ALLOWED_DBS = 'uniconnect_clone';

  const config = loadDispatcherAuthConfig();
  const result = isDispatcherAuthorized(config, 'other_database');
  assert(result.authorized === false, 'wrong database name denied');
  assert(result.reason === 'database_not_in_allowlist', 'correct denial reason');
  restoreEnv();
}

function testSimilarDatabaseName(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'live';
  process.env.GENERATION_DISPATCHER_ALLOWED_DBS = 'uniconnect_clone';

  const config = loadDispatcherAuthConfig();
  const result = isDispatcherAuthorized(config, 'uniconnect_clone_backup');
  assert(result.authorized === false, 'similar database name denied');
  assert(result.reason === 'database_not_in_allowlist', 'correct denial reason');

  const result2 = isDispatcherAuthorized(config, 'uniconnect');
  assert(result2.authorized === false, 'uniconnect denied without opt-in');
  restoreEnv();
}

function testEmptyAllowlistLiveMode(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'live';
  process.env.GENERATION_DISPATCHER_ALLOWED_DBS = '';

  let threw = false;
  try {
    loadDispatcherAuthConfig();
  } catch {
    threw = true;
  }
  assert(threw, 'empty allowlist in live mode throws');
  restoreEnv();
}

function testWildcardAttempts(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'live';
  process.env.GENERATION_DISPATCHER_ALLOWED_DBS = 'uniconnect*';

  const config = loadDispatcherAuthConfig();
  const result = isDispatcherAuthorized(config, 'uniconnect_clone');
  assert(result.authorized === false, 'wildcard pattern does not match');
  assert(result.reason === 'database_not_in_allowlist', 'correct denial reason');

  const result2 = isDispatcherAuthorized(config, 'uniconnect*');
  assert(result2.authorized === true, 'literal wildcard string matches itself');
  restoreEnv();
}

function testMalformedConfiguration(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'invalid';
  delete process.env.GENERATION_DISPATCHER_ALLOWED_DBS;

  let threw = false;
  try {
    loadDispatcherAuthConfig();
  } catch (error) {
    threw = true;
    assert((error as Error).message.includes('Invalid GENERATION_DISPATCHER_MODE'), 'error message mentions invalid mode');
  }
  assert(threw, 'malformed mode throws');
  restoreEnv();
}

function testIsolatedTestDatabase(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'test';
  delete process.env.GENERATION_DISPATCHER_ALLOWED_DBS;

  const config = loadDispatcherAuthConfig();
  const result = isDispatcherAuthorized(config, 'uniconnect_phase2g36_test_dispatcher');
  assert(result.authorized === true, 'isolated test database allowed in test mode');
  assert(result.reason === 'isolated_test_database', 'correct authorization reason');
  restoreEnv();
}

function testProductionDatabaseRefusal(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'live';
  process.env.GENERATION_DISPATCHER_ALLOWED_DBS = 'uniconnect_clone';

  const config = loadDispatcherAuthConfig();
  const result = isDispatcherAuthorized(config, 'uniconnect');
  assert(result.authorized === false, 'production database denied');
  assert(result.reason === 'database_not_in_allowlist', 'correct denial reason');
  restoreEnv();
}

function testLiveModeMultipleDatabases(): void {
  restoreEnv();
  process.env.GENERATION_DISPATCHER_MODE = 'live';
  process.env.GENERATION_DISPATCHER_ALLOWED_DBS = 'uniconnect_clone, uniconnect_phase2g36_test_dispatcher';

  const config = loadDispatcherAuthConfig();
  assertEqual(config.allowedDbs, ['uniconnect_clone', 'uniconnect_phase2g36_test_dispatcher'], 'allowlist parsed correctly');

  const result1 = isDispatcherAuthorized(config, 'uniconnect_clone');
  assert(result1.authorized === true, 'first allowlisted database allowed');

  const result2 = isDispatcherAuthorized(config, 'uniconnect_phase2g36_test_dispatcher');
  assert(result2.authorized === true, 'second allowlisted database allowed');

  const result3 = isDispatcherAuthorized(config, 'other_db');
  assert(result3.authorized === false, 'non-allowlisted database denied');
  restoreEnv();
}

void main();
