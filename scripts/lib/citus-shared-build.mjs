import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const CITUS_SHARED_BUILD_PROJECTS = [
  '@alga-psa/db',
  '@alga-psa/core',
  '@alga-psa/shared',
  '@alga-psa/types',
  '@alga-psa/event-bus',
  '@alga-psa/event-schemas',
  '@alga-psa/validation',
  '@alga-psa/formatting',
  '@alga-psa/search',
];

const REQUIRED_DIST_OUTPUTS = [
  'packages/core/dist/lib/formatters.js',
  'packages/db/dist/index.js',
  'shared/dist/index.js',
];

/**
 * Ensures workspace packages whose exports point to `dist/` are built before
 * Vitest / worker subprocesses run in environments that start from `npm ci`
 * (such as `citus-migration-smoke.yml`).
 */
export function ensureCitusSharedPackagesBuilt(root, runSpawn = spawnSync) {
  if (!existsSync(path.join(root, 'nx.json')) || !existsSync(path.join(root, 'packages/core/package.json'))) {
    return { built: false, reason: 'not_full_workspace' };
  }
  const missing = REQUIRED_DIST_OUTPUTS.filter((rel) => !existsSync(path.join(root, rel)));
  if (missing.length === 0) {
    return { built: false, reason: 'already_built' };
  }
  const nxBin = path.join(root, 'node_modules/nx/dist/bin/nx.js');
  const args = [
    nxBin,
    'run-many',
    '-t',
    'build',
    `--projects=${CITUS_SHARED_BUILD_PROJECTS.join(',')}`,
    '--parallel=3',
  ];
  const res = runSpawn(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      NX_DAEMON: 'false',
      NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=8192',
    },
  });
  if (res.status !== 0) {
    throw new Error(`Shared package build failed for Citus runtime tests (missing: ${missing.join(', ')})`);
  }
  return { built: true, missing };
}
