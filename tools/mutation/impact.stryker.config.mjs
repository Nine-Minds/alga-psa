import pilot from '../../stryker.config.mjs';
import { modules, suites } from './impact-scope.mjs';

export default {
  ...pilot,
  testRunner: 'impact-reference',
  plugins: ['@stryker-mutator/vitest-runner', './tools/mutation/impact-runner.mjs'],
  vitest: { configFile: 'tools/mutation/impact.vitest.config.ts', related: false },
  mutate: modules,
  ignorePatterns: [
    ...pilot.ignorePatterns,
    '!tools/mutation/impact-scope.mjs', '!tools/mutation/impact.vitest.config.ts',
    ...[...modules, ...suites].map(file => '!' + file),
  ],
  coverageAnalysis: 'off',
  disableBail: true,
  reporters: ['progress', 'json'],
  jsonReporter: { fileName: 'reports/mutation/impact/mutation.json' },
};
