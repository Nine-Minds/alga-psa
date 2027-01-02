// Fixture test for scripts/guard-retired-server-actions.mjs.
//
// Run: node --test scripts/tests/guard-retired-server-actions.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const GUARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'guard-retired-server-actions.mjs');

const CLEAN = { exportedName: 'updateUser', filename: 'packages/users/src/actions/userActions.ts' };

function runGuard(manifest) {
  const nextDir = mkdtempSync(path.join(tmpdir(), 'retired-actions-'));
  try {
    if (manifest !== undefined) {
      mkdirSync(path.join(nextDir, 'server'));
      writeFileSync(path.join(nextDir, 'server', 'server-reference-manifest.json'), JSON.stringify(manifest));
    }
    return spawnSync(process.execPath, [GUARD, nextDir], { encoding: 'utf8' });
  } finally {
    rmSync(nextDir, { recursive: true, force: true });
  }
}

describe('guard-retired-server-actions', () => {
  test('passes a clean manifest with an empty edge map', () => {
    const result = runGuard({ node: { a: CLEAN }, edge: {} });
    assert.equal(result.status, 0, result.stderr);
  });

  test('accepts recoverPassword from useRegister.tsx', () => {
    const result = runGuard({
      node: {
        a: {
          exportedName: 'recoverPassword',
          filename: 'packages/auth/src/actions/useRegister.tsx',
        },
      },
      edge: {},
    });
    assert.equal(result.status, 0, result.stderr);
  });

  for (const runtime of ['node', 'edge']) {
    for (const exportedName of ['initiateRegistration', 'registerUser', 'verifyRegisterUser']) {
      test(`fails on retired export ${exportedName} in the ${runtime} map`, () => {
        const result = runGuard({
          node: { a: CLEAN },
          edge: {},
          [runtime]: { b: { ...CLEAN, exportedName } },
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, new RegExp(exportedName));
      });
    }
  }

  test('fails on an entry from a retired module', () => {
    const result = runGuard({
      node: { a: { exportedName: 'other', filename: '../../packages/auth/src/lib/registrationHelpers.ts' } },
      edge: {},
    });
    assert.equal(result.status, 1);
  });

  for (const [name, manifest] of [
    ['is missing', undefined],
    ['has no entries', { node: {}, edge: {} }],
    ['has entries without the expected fields', { node: { a: { workers: {} } }, edge: {} }],
  ]) {
    test(`rejects a manifest that ${name}`, () => {
      assert.equal(runGuard(manifest).status, 2);
    });
  }
});
