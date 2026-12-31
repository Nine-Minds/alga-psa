import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

// Use the same serial, isolated forks and schema bootstrap as the required
// lanes. The parent process checks the complete file and assertion inventory.
export function runVitest({ root, lane, reference, output }) {
  if (!['integration', 'workspace-db'].includes(lane) || !reference?.length) {
    throw new Error('Expected a non-empty integration or workspace-db reference');
  }
  const cwd = path.join(root, 'server');
  const config = lane === 'workspace-db' ? 'vitest.workspace-db.config.ts' : 'vitest.config.ts';
  mkdirSync(output, { recursive: true });
  const report = path.join(output, 'results.json');
  rmSync(report, { force: true });
  const result = spawnSync(process.execPath, [
    path.join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', config,
    '--retry=0', '--maxWorkers=1', '--no-file-parallelism',
    '--reporter=json', '--outputFile.json=' + report,
    ...reference.map(file => path.relative(cwd, path.join(root, file))),
  ], {
    cwd, stdio: 'inherit',
    env: {
      ...process.env, NODE_ENV: 'test', APP_ENV: 'test', ALGA_USAGE_STATS: 'false',
      VITEST_SEED: '20260610', REQUIRE_DB: '1', SKIP_DB_TESTS: '', REAL_REDIS: '1',
    },
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error('Vitest terminated by ' + result.signal);
  return result.status;
}
