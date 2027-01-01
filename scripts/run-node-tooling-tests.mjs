#!/usr/bin/env node
import { isNodeToolingTest } from './lib/test-discovery.mjs';
import { runNodeSuite } from './lib/run-node-suite.mjs';

runNodeSuite({
  suite: 'node-tooling',
  isCandidate: isNodeToolingTest,
  exclusionFile: 'scripts/node-test-exclusions.json',
  prepare: [
    // Native package import tests need the published entry points and their runtime dependencies.
    {
      command: 'npm',
      args: ['exec', '--', 'nx', 'run-many', '-t', 'build', '--projects=@alga-psa/shared,@alga-psa/billing', '--parallel=3'],
    },
    ...['@alga-psa/emulator-host', '@alga-psa/emulator-stripe'].map(workspace => ({
      command: 'npm', args: ['run', 'build', `--workspace=${workspace}`],
    })),
  ],
});
