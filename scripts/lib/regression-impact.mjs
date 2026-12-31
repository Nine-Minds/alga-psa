import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { buildImportGraph } from './impact-graph.mjs';
import { rankTests, strategies } from './impact-ranking.mjs';
import { readChangedFiles } from './integration-selection.mjs';
import { readShardDurations } from './server-unit-durations.mjs';
import { repositoryTestFiles, isIntegrationTest, isPostgresIntegrationTest, isWorkspaceDbTest } from './test-discovery.mjs';

// A browser talks to a running application. TypeScript can follow its fixtures,
// but cannot follow an HTTP request. Declare those product boundaries here.
const journeys = [
  [/billing|invoice|payment|contract|accounting|usage|stripe|algapay|quickbooks|xero|qbo/,
    ['invoice-designer-persistence', 'invoice-generation', 'invoice-ticket-ownership',
      'time-approval-invoice', 'usage-invoice-preview', 'stripe-payment', 'qbo-export', 'xero-export']],
  [/ticket|portal|clients|contact/, ['portal-discovery', 'portal-identity', 'portal-ticket-roundtrip',
    'invoice-ticket-ownership', 'inbound-email', 'microsoft-mailbox']],
  [/email|mailbox|smtp|microsoft|calendar|webhook|oauth|integration|graph|scheduling/,
    ['inbound-email', 'microsoft-calendar', 'microsoft-mailbox', 'microsoft-oauth-rejection', 'microsoft-webhook-validation']],
  [/time|approv|project/, ['time-approval-invoice']],
  [/locale|i18n|translation/, ['server-rendered-locale']],
];
const journey = name => 'e2e-tests/tests/' + name + '.spec.ts';
const docs = /^(?:(?:ee\/|sdk\/)?docs\/|[^/]+\.md$)/;
const packageOf = file => file.match(/^(?:ee\/)?packages\/[^/]+\//)?.[0];

export function fullReason(file, browser) {
  if (docs.test(file) || file.startsWith('scripts/tests/')) return;
  if (file.startsWith('e2e-tests/')) {
    if (browser && !file.startsWith('e2e-tests/tests/')) return 'browser harness';
    return;
  }
  if (/^server\/public\/locales\/.*\.json$/.test(file)) return;
  if (/^(?:ee\/)?packages\/(?:db|auth|authorization|tenancy|core)\/|\/(?:migrations|seeds|middleware|test-utils|setup|auth|tenancy|db)(?:[./]|$)/.test(file)) return 'shared runtime';
  if (browser && /^packages\/(?:ui|ui-kit)\//.test(file)) return 'shared UI';
  if (!/^(?:(?:ee\/)?(?:server\/src|packages\/[^/]+\/(?:src|tests))|shared|ee\/temporal-workflows\/src|services\/workflow-worker\/src)\/.+\.[cm]?[jt]sx?$/.test(file)
    || /\/(?:vitest|tsconfig|instrumentation|layout|globalSetup)[^/]*\./.test(file)) return 'outside graph';
}

export function planLane({ tests, changed, distances, required, durations, fallback, minimum }) {
  if (!tests.length) throw new Error('Empty shadow inventory');
  const rows = rankTests({ tests, changed, distances, names: new Map(), durations });
  for (const row of rows) {
    row.required = required.get(row.test);
    // Keep immediate imports in every control, including small budgets.
    if (row.distance === 1) row.required ??= 'direct import';
  }
  const { combined, budget15, budget10, budget5 } = strategies(rows, 0.2, fallback, minimum);
  const dependency = [...new Set([...combined, ...rows.filter(row => row.distance).map(row => row.test)])].sort();
  return { fallback, rows, plans: { dependency, budget20: combined, budget15, budget10, budget5 } };
}

export function planRegression({ root, base, revision, runId, runAttempt }) {
  const diff = readChangedFiles({ cwd: root, base, head: revision });
  const lanes = regressionPlanner(root)(diff);
  return { schemaVersion: 1, revision, base, runId, runAttempt, changed: diff, lanes };
}

// A mutation campaign asks about multiple independent edits to the same
// checkout. Freeze discovery once and build the import graph on first use.
export function regressionPlanner(root) {
  const files = repositoryTestFiles(root);
  const integration = files.filter(file => isIntegrationTest(file) && isPostgresIntegrationTest(file));
  const workspace = files.filter(isWorkspaceDbTest);
  const browser = files.filter(file => file.startsWith('e2e-tests/tests/'));
  const tests = [...integration, ...workspace, ...browser];
  let graph;
  const distancesFor = changed => (graph ??= buildImportGraph(root, tests))(changed);
  return diff => predictLanes({ root, files, integration, workspace, browser, distancesFor }, diff);
}

function predictLanes({ root, files, integration, workspace, browser, distancesFor }, diff) {
  const read = file => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
  const changed = (diff ?? []).filter(file => !docs.test(file));
  const deleted = changed.find(file => !existsSync(path.join(root, file)));
  const global = !diff ? 'missing comparison' : !changed.length ? 'no code diff' : deleted ? 'removed input' : null;
  const fallback = isBrowser => global || changed.map(file => fullReason(file, isBrowser)).find(Boolean) || null;
  const dbFallback = fallback(false), browserFallback = fallback(true);
  const distances = dbFallback && browserFallback ? new Map() : distancesFor(changed);
  const lanes = {};
  const tier = new Map();
  for (const entry of read('server/src/test/integration/tier1.manifest.json').paths) {
    const prefix = path.posix.join('server', entry);
    const matches = integration.filter(file => file === prefix || file.startsWith(prefix + '/'));
    if (!matches.length) throw new Error('Unknown Tier-1 entry ' + entry);
    for (const file of matches) tier.set(file, 'Tier 1');
  }
  lanes.integration = planLane({ tests: integration, changed, distances, required: tier,
    durations: readShardDurations(root, 'integration').durationsMs, fallback: dbFallback, minimum: 4 });

  const packages = new Set(changed.map(packageOf).filter(Boolean));
  const local = new Map(workspace.filter(test => packages.has(packageOf(test))).map(test => [test, 'changed package']));
  lanes['workspace-db'] = planLane({ tests: workspace, changed, distances, required: local,
    durations: {}, fallback: dbFallback, minimum: 1 });

  // Test naming conventions such as ".contract.test" are not product edges.
  const sources = changed.filter(file => !files.includes(file));
  const providers = read('scripts/browser-provider-requirements.json').editions;
  const weights = read('e2e-tests/journey-weights.json').editions;
  for (const edition of ['community', 'enterprise']) {
    const required = new Map(['login', 'tenant-identity', 'portal-identity', 'msp-access-redirects']
      .map(name => [journey(name), 'identity']));
    for (const { identity } of providers[edition].requirements) required.set(identity[0], 'provider');
    for (const [pattern, names] of journeys) {
      if (sources.some(file => pattern.test(file.toLowerCase()))) {
        for (const name of names) if (!required.has(journey(name))) required.set(journey(name), 'product boundary');
      }
    }
    for (const file of required.keys()) if (!browser.includes(file)) throw new Error('Unknown journey ' + file);
    for (const file of browser) if (!Object.hasOwn(weights[edition], file)) required.set(file, 'new journey');
    const durations = Object.fromEntries(Object.entries(weights[edition]).map(([file, seconds]) => [file, seconds * 1000]));
    lanes[edition] = planLane({ tests: browser, changed, distances, required, durations, fallback: browserFallback, minimum: 1 });
  }
  return lanes;
}
