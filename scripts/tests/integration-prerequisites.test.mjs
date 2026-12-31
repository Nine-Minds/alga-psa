import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

test('integration prerequisites overlap and wait for both results even on failure', t => {
  const workflow = parse(readFileSync(new URL('../../.github/workflows/integration-tests.yml', import.meta.url), 'utf8'));
  const step = workflow.jobs['integration-tests'].steps.find(s => s.id === 'integration_prerequisites');
  // Each tool waits for its peer to start. Keep the build running until after
  // the browser install finishes, including when Chromium cannot be installed.
  const fixture = `
    rendezvous() {
      for ((i=0; i<200; i++)); do
        if [[ -f "$1" ]]; then return 0; fi
        sleep 0.01
      done
      return 99
    }
    npx() {
      if [[ "$1" = nx ]]; then
        touch building
        rendezvous browser-done || return 99
        sleep 0.05
        echo build >> finished
        return "$BUILD_EXIT"
      fi
      rendezvous building || return 99
      echo browser >> finished
      touch browser-done
      return "$BROWSER_EXIT"
    }
  `;
  for (const [browser, build] of [[0, 0], [1, 0], [0, 2], [1, 2]]) {
    const cwd = mkdtempSync(join(tmpdir(), 'integration-prereqs-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', fixture + step.run], {
      cwd, timeout: 6000, encoding: 'utf8', env: { PATH: process.env.PATH, BROWSER_EXIT: String(browser), BUILD_EXIT: String(build) },
    });
    assert.ifError(result.error);
    assert.equal(result.status, build || browser, result.stderr);
    assert.equal(readFileSync(join(cwd, 'finished'), 'utf8'), 'browser\nbuild\n');
  }
});
