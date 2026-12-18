import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../verify-sparse-checkout.mjs', import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'inventory-checkout-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const verify = profile => spawnSync(process.execPath, [script, profile], { cwd, encoding: 'utf8' });
  const put = (file, content = 'export {};') => {
    const absolute = path.join(cwd, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  const commit = () => {
    git('add', '.');
    git('-c', 'user.email=ci@example.invalid', '-c', 'user.name=CI', 'commit', '-qm', 'fixture');
  };
  git('init', '-q');
  put('scripts/example.mjs');
  put('server/src/test/integration/tier1.manifest.json', '{}');
  put('server/first.spec.tsx');
  put('packages/a space/example.test.mts');
  put('packages/module.ts');
  commit();
  return { git, verify, commit, cwd, exists: file => existsSync(path.join(cwd, file)) };
}

test('full integration discovery uses the index while React inventory needs the actual sources', t => {
  const { git, verify, exists } = fixture(t);
  git('sparse-checkout', 'set', '--no-cone', '/scripts/', '/server/src/test/integration/tier1.manifest.json');
  const check = verify('integration');
  assert.equal(check.status, 0, check.stderr);
  assert.equal(exists('server/first.spec.tsx'), false);
  assert.equal(verify('inventory').status, 0);
  assert.ok(exists('server/first.spec.tsx'));
  assert.ok(exists('packages/a space/example.test.mts'));
  git('sparse-checkout', 'set', '--no-cone', '/scripts/', '*.test.*', '*.spec.*');
  assert.equal(verify('inventory').status, 0);
  assert.equal(exists('packages/module.ts'), false);
  git('rm', '--cached', '-q', 'server/first.spec.tsx');
  assert.notEqual(verify('inventory').status, 0);
});

test('linked tests restore their targets even when the sparse patterns omit them', t => {
  const { cwd, git, commit, verify, exists } = fixture(t);
  symlinkSync('module.ts', path.join(cwd, 'packages/link.test.ts'));
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/scripts/', '*.test.*', '*.spec.*');
  assert.equal(exists('packages/link.test.ts'), false);
  const restored = verify('inventory');
  assert.equal(restored.status, 0, restored.stderr);
  assert.ok(exists('packages/link.test.ts'));
});
