import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../wait-for-install-setup.mjs', import.meta.url));
const id = 'a'.repeat(64);
const good = `${id} alga-e2e-test setup exited 0 false 0 ""`;

// The wait command blocks until both concurrent tasks have started. A
// synchronous implementation cannot get through this barrier.
function run(t, overrides = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'install-setup-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const executable = (name, body) => writeFileSync(join(cwd, name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o755 });
  executable('docker-compose', `
    [[ $1 == -p && $2 == alga-e2e-test ]] || exit 99
    shift 2
    case "$*" in
      'ps --all --quiet setup') echo "$IDS" ;;
      'up --no-build --no-deps --quiet-pull --wait --wait-timeout 180 -d temporal-dev')
        touch temporal
        exit "$TEMPORAL" ;;
      'pull --policy missing --quiet imap-test-server')
        touch mail
        exit "$MAIL" ;;
      *) exit 98 ;;
    esac
  `);
  executable('docker', `
    case "$1" in
      wait)
        [[ $2 == "$EXPECTED" ]] || exit 97
        if [[ "$IMAGE_TRANSPORT" == registry ]]; then
          for i in {1..80}; do
            [[ -f temporal && -f mail ]] && break
            sleep 0.02
          done
          [[ -f temporal && -f mail ]] || exit 96
        fi
        echo "$CODE"
        exit "$WAIT" ;;
      inspect)
        [[ "$6" == "$EXPECTED" ]] || exit 95
        echo "$STATE"
        exit "$INSPECT" ;;
      *) exit 94 ;;
    esac
  `);
  const child = spawnSync(process.execPath, [script], { cwd, timeout: 6000, encoding: 'utf8',
    env: { PATH: cwd + ':' + process.env.PATH, IMAGE_TRANSPORT: 'registry', EXPECTED: id, IDS: id,
      STATE: good, WAIT: '0', CODE: '0', INSPECT: '0', TEMPORAL: '0', MAIL: '0', ...overrides } });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  return { ...child, tasks: readdirSync(cwd).filter(name => ['temporal', 'mail'].includes(name)).sort() };
}

test('setup waits for both services on registry builds and leaves archive startup alone', t => {
  const registry = run(t);
  assert.equal(registry.status, 0, registry.stderr);
  assert.deepEqual(registry.tasks, ['mail', 'temporal']);
  const archive = run(t, { IMAGE_TRANSPORT: 'artifact' });
  assert.equal(archive.status, 0, archive.stderr);
  assert.deepEqual(archive.tasks, []);
});

test('only a clean exit by the same setup container permits the installation to continue', t => {
  const failures = [
    { IDS: '' }, { IDS: id + '\n' + id }, { WAIT: '1' }, { CODE: '1' }, { CODE: '' }, { INSPECT: '1' },
    { TEMPORAL: '1' }, { MAIL: '1' },
    ...[[id, 'b'.repeat(64)], ['setup', 'server'], ['alga-e2e-test', 'another'], ['exited', 'running'],
      ['exited 0', 'exited 1'], ['false', 'true'], ['false 0', 'false 1'], ['""', '"error"']]
      .map(([from, to]) => ({ STATE: good.replace(from, to) })),
  ];
  for (const failure of failures) {
    const child = run(t, failure);
    assert.equal(child.status, 1, JSON.stringify(failure));
    assert.match(child.stderr, /Fresh installation prerequisites failed/);
    assert.deepEqual(child.tasks, ['mail', 'temporal']);
  }
});
