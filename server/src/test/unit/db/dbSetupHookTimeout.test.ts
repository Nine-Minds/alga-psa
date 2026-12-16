import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FULL_MIGRATE_DB_SETUP_HOOK_TIMEOUT_MS,
  TEMPLATE_CLONE_DB_SETUP_HOOK_TIMEOUT_MS,
  dbSetupHookTimeoutMs,
} from '../../../../test-utils/dbSetupHookTimeout';

const serverRoot = path.resolve(__dirname, '../../../..');

// Read the hook budget server/vitest.config.ts resolves for a given backend, in
// a fresh process so the module-level constant sees that environment.
function configuredHookTimeout(backend: string | undefined): number {
  const env = { ...process.env };
  delete env.TEST_DB_BACKEND;
  if (backend) env.TEST_DB_BACKEND = backend;
  const script = "import('./test-utils/dbSetupHookTimeout.ts').then((m) => console.log(m.DB_SETUP_HOOK_TIMEOUT_MS))";
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '-e', script], {
    cwd: serverRoot,
    env,
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(0);
  return Number(result.stdout.trim());
}

describe('DB setup hook budget', () => {
  it('keeps the template-clone budget for the default backend', () => {
    expect(dbSetupHookTimeoutMs({})).toBe(TEMPLATE_CLONE_DB_SETUP_HOOK_TIMEOUT_MS);
    expect(configuredHookTimeout(undefined)).toBe(TEMPLATE_CLONE_DB_SETUP_HOOK_TIMEOUT_MS);
  });

  // Citus disables template cloning, so beforeAll runs the full migration chain
  // plus seeds (~110-120s on CI). The clone-sized 120s budget timed out
  // ampMigrationLedger.integration.test.ts before its assertions ran.
  it('gives Citus suites a budget that covers a full migrate + seed', () => {
    expect(dbSetupHookTimeoutMs({ TEST_DB_BACKEND: 'citus' })).toBe(FULL_MIGRATE_DB_SETUP_HOOK_TIMEOUT_MS);
    expect(FULL_MIGRATE_DB_SETUP_HOOK_TIMEOUT_MS).toBeGreaterThanOrEqual(2 * TEMPLATE_CLONE_DB_SETUP_HOOK_TIMEOUT_MS);
    expect(configuredHookTimeout('citus')).toBe(FULL_MIGRATE_DB_SETUP_HOOK_TIMEOUT_MS);
  });
});
