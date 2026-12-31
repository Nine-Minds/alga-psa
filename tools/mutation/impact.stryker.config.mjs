import pilot from '../../stryker.config.mjs';
import { campaigns, modules, suites } from './impact-scope.mjs';

const campaign = campaigns.find(item => item.zone === (process.env.IMPACT_ZONE ?? 'UTC'));
if (!campaign) throw new Error('Unknown mutation campaign');

export default {
  ...pilot,
  testRunner: 'impact-reference',
  plugins: ['@stryker-mutator/vitest-runner', './tools/mutation/impact-runner.mjs'],
  vitest: { configFile: 'tools/mutation/impact.vitest.config.ts', related: false },
  mutate: campaign.modules,
  ignorePatterns: [
    ...pilot.ignorePatterns,
    '!tools/mutation/impact-scope.mjs', '!tools/mutation/impact.vitest.config.ts',
    ...[...modules, ...suites].map(file => '!' + file),
  ],
  coverageAnalysis: 'off',
  disableBail: true,
  reporters: ['progress', 'json'],
  jsonReporter: { fileName: campaign.directory + '/mutation.json' },
};
