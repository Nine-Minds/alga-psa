import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildImportGraph } from './lib/impact-graph.mjs';
import { readChangedFiles } from './lib/integration-selection.mjs';
import { readShardDurations } from './lib/server-unit-durations.mjs';
import { isIntegrationTest, isPostgresIntegrationTest, repositoryTestFiles } from './lib/test-discovery.mjs';

// Size workers only. Each runner and the independent verifier still discover
// the entire manifest and affected set with Vitest. Missing timings give no
// credit toward an extra worker. Four journals identify a full integration
// run to update-shard-durations, so partial runs always stay below four.
export function tier1Capacity(root, changed) {
  const weights = readShardDurations(root, 'integration')?.durationsMs;
  if (!weights || !changed?.length) return 1;
  const files = repositoryTestFiles(root).filter(file => isIntegrationTest(file) && isPostgresIntegrationTest(file));
  const manifest = JSON.parse(readFileSync(path.join(root, 'server/src/test/integration/tier1.manifest.json'), 'utf8'));
  const prefixes = manifest.paths.map(entry => path.posix.join('server', entry));
  const floor = new Set(files.filter(file => prefixes.some(p => file === p || file.startsWith(p + '/'))));
  const distances = buildImportGraph(root, files)(changed);
  let cost = 0;
  for (const file of files) {
    if (!floor.has(file) && distances.get(file) === undefined) continue;
    const ms = weights[file];
    if (Number.isFinite(ms) && ms > 0) cost += ms;
  }
  // Leave room for setup and the independent verification job. Never
  // schedule more workers than there are mandatory files to distribute.
  const target = 25 * 60_000;
  return Math.max(1, Math.min(3, floor.size, Math.ceil(cost / target)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cwd = process.cwd();
  const total = tier1Capacity(cwd, readChangedFiles({
    cwd, base: process.env.TIER1_BASE_SHA, head: process.env.TIER1_HEAD_SHA,
  }));
  const shards = Array.from({ length: total }, (_, i) => i + 1);
  console.log('Tier-1 integration workers:', total);
  appendFileSync(process.env.GITHUB_OUTPUT, `shards=${JSON.stringify(shards)}\ntotal=${total}\n`);
}
