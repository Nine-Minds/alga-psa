import { strykerPlugins as plugins } from '@stryker-mutator/vitest-runner';

// Vitest runner 10 returns per-test mutant coverage even with analysis off.
// Stryker uses it when present, so discard the dry-run hints here. Keep the
// complete test inventory and reject any attempt to narrow a mutant run.
const vitest = plugins.find(plugin => plugin.name === 'vitest' && plugin.kind === 'TestRunner');
function createRunner(...args) {
  const runner = vitest.factory(...args);
  const dryRun = runner.dryRun.bind(runner);
  runner.dryRun = async options => {
    const result = await dryRun(options);
    delete result.mutantCoverage;
    return result;
  };
  const mutantRun = runner.mutantRun.bind(runner);
  runner.mutantRun = options => {
    if (options.testFilter) throw new Error('Reference run cannot use a test filter');
    return mutantRun(options);
  };
  return runner;
}
createRunner.inject = vitest.factory.inject;
export const strykerPlugins = [{ ...vitest, name: 'impact-reference', factory: createRunner }];
