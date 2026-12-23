import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { DETAIL_HEADER, HEADER as METRICS_HEADER, recordsCoverageDetail } from '../record-test-metrics.mjs';
import { BROWSER_WEEKLY_HEADER } from '../lib/browser-metrics-retention.mjs';
import { DETAIL_RETENTION_DAYS, RUN_RETENTION_DAYS, SUMMARY_RETENTION_DAYS, WORKBOOK_CELL_LIMIT,
  planTabRetention, testMetricsRetentionPolicies } from '../lib/test-metrics-retention.mjs';
import { checkTestMetricsHeadroom, runTestMetricsRetention } from '../test-metrics-retention.mjs';
import { columnLetter, createSheetsClient } from '../lib/sheets-client.mjs';

// 2026-11-23 with a 30-day window puts the cutoff at 2026-10-24T12:00Z.
const NOW = Date.UTC(2026, 10, 23, 12);
const OLD_A = '2026-07-14T19:27:02.274Z', OLD_B = '2026-10-24T11:59:59.999Z';
const KEPT = '2026-10-24T12:00:00.000Z', RECENT = '2026-11-21T04:22:41.410Z';
// Grid rows 2-3 and 6 are past the window, row 4 is an allocated blank, row 5
// has an unreadable timestamp and rows 7-8 are inside the window.
const COLUMN = [OLD_A, OLD_A, '', 'sometime last summer', OLD_B, KEPT, RECENT];
const policyFor = tab => testMetricsRetentionPolicies({}).find(policy => policy.tab === tab);
const COVERAGE = policyFor('coverage_by_dir');

test('rows older than the window are deleted bottom-up; blank and unreadable rows stay', () => {
  const plan = planTabRetention({ policy: COVERAGE, header: [...DETAIL_HEADER], column: COLUMN, now: NOW });
  assert.equal(plan.expiredRowCount, 3);
  assert.equal(plan.retainedRowCount, 2);
  assert.equal(plan.unreadableTimestampCount, 1);
  assert.deepEqual(plan.deletions, [
    { startIndex: 5, endIndex: 6, values: [OLD_B] },
    { startIndex: 1, endIndex: 3, values: [OLD_A, OLD_A] }]);
});

test('a legacy header prefix and user-added trailing columns are both accepted', () => {
  for (const header of [DETAIL_HEADER.slice(0, 13), [...DETAIL_HEADER, 'review notes']]) {
    assert.equal(planTabRetention({ policy: COVERAGE, header, column: [RECENT], now: NOW }).expiredRowCount, 0);
  }
});

for (const [name, header] of [['no header', []], ['a foreign header', ['when', 'what']],
  ['a reordered header', [DETAIL_HEADER[1], DETAIL_HEADER[0], ...DETAIL_HEADER.slice(2)]]]) {
  test(`${name} stops the plan rather than deleting by guessed column positions`, () => {
    assert.throws(() => planTabRetention({ policy: COVERAGE, header, column: COLUMN, now: NOW }));
  });
}

test('weekly summaries age from the end of their ISO week', () => {
  const policy = policyFor('browser_readiness_weekly');
  // 365 days before 2026-11-23T12:00Z is 2025-11-23T12:00Z. 2025-W47 ends
  // Monday 2025-11-24, so it stays; 2025-W46 ended 2025-11-17 and goes.
  const plan = planTabRetention({ policy, header: [...BROWSER_WEEKLY_HEADER],
    column: ['2025-W46', '2025-W47', '2026-W40', 'not a week'], now: NOW });
  assert.equal(plan.expiredRowCount, 1);
  assert.equal(plan.retainedRowCount, 2);
  assert.equal(plan.unreadableTimestampCount, 1);
  assert.deepEqual(plan.deletions, [{ startIndex: 1, endIndex: 2, values: ['2025-W46'] }]);
});

test('every tab the CI writes has a window; tab names follow the writers\' env overrides', () => {
  const tabs = testMetricsRetentionPolicies({}).map(policy => `${policy.tab}:${policy.days}`);
  assert.deepEqual(tabs, [
    `metrics:${RUN_RETENTION_DAYS}`, `coverage_by_dir:${DETAIL_RETENTION_DAYS}`, `gate_runs:${RUN_RETENTION_DAYS}`,
    `i18n_locale_quality:${DETAIL_RETENTION_DAYS}`, `workflow_health:${RUN_RETENTION_DAYS}`,
    `flaky_tests:${RUN_RETENTION_DAYS}`, `browser_readiness_weekly:${SUMMARY_RETENTION_DAYS}`]);
  const renamed = testMetricsRetentionPolicies({ TEST_METRICS_SHEET_TAB: 'm2', GATE_METRICS_SHEET_TAB: 'g2',
    I18N_METRICS_SHEET_TAB: 'i2' }).map(policy => policy.tab);
  assert.deepEqual(renamed.slice(0, 4), ['m2', 'coverage_by_dir', 'g2', 'i2']);
});

// A workbook with metrics (one expired row), coverage_by_dir (COLUMN), a
// hand-made tab nothing manages, and no gate or i18n tabs at all.
function sheetsFixture({ coverage = COLUMN, metrics = [OLD_A, RECENT], failFirst } = {}) {
  const state = { columns: { metrics: [...metrics], coverage_by_dir: [...coverage] }, requests: [], batchUpdates: [],
    onVerify: () => {}, verifying: false, failFirst, sleeps: [] };
  const grid = { metrics: { id: 5, header: METRICS_HEADER }, coverage_by_dir: { id: 91, header: DETAIL_HEADER } };
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
  const request = async (input, options) => {
    const url = new URL(input);
    state.requests.push({ url, method: options.method ?? 'GET' });
    assert.equal(options.headers.authorization, 'Bearer sheets-token');
    if (state.failFirst && state.failFirst-- > 0) return json({ error: { code: 429 } }, 429);
    if (url.searchParams.get('fields') === 'spreadsheetId,sheets.properties') {
      return json({ spreadsheetId: 'sheet-id', sheets: [
        ...Object.entries(grid).map(([title, tab]) => ({ properties: { sheetId: tab.id, title,
          gridProperties: { rowCount: state.columns[title].length + 1, columnCount: tab.header.length } } })),
        { properties: { sheetId: 7, title: 'scratch', gridProperties: { rowCount: 1000, columnCount: 26 } } }] });
    }
    if (url.pathname.endsWith(':batchUpdate')) {
      const body = JSON.parse(options.body);
      state.batchUpdates.push(body);
      for (const { deleteDimension: { range } } of body.requests) {
        const title = Object.keys(grid).find(name => grid[name].id === range.sheetId);
        state.columns[title].splice(range.startIndex - 1, range.endIndex - range.startIndex);
      }
      return json({ replies: [] });
    }
    const range = decodeURIComponent(url.pathname.split('/values/')[1]);
    const head = /^'(\w+)'!A1:([A-Z]+)1$/.exec(range);
    if (head) return json({ values: [[...grid[head[1]].header]] });
    const cells = /^'(\w+)'!A(\d+):A(\d+)$/.exec(range);
    assert.ok(cells, range);
    if (state.verifying) state.onVerify(cells[1]);
    const rows = state.columns[cells[1]].slice(Number(cells[2]) - 2, Number(cells[3]) - 1)
      .map(value => (value === '' ? [] : [value]));
    while (rows.length && rows.at(-1).length === 0) rows.pop();
    return json({ range, majorDimension: 'ROWS', values: rows });
  };
  const logs = [];
  const base = { env: { TEST_METRICS_SHEET_ID: 'sheet-id' }, token: 'sheets-token', request,
    sleep: async ms => { state.sleeps.push(ms); }, log: line => logs.push(line) };
  const run = options => runTestMetricsRetention({ ...base, now: NOW, ...options });
  const headroom = options => checkTestMetricsHeadroom({ ...base, ...options });
  return { state, run, headroom, logs };
}

test('a dry run reports every tab\'s plan and writes nothing', async () => {
  const { state, run, logs } = sheetsFixture();
  const result = await run();
  assert.equal(result.applied, false);
  assert.deepEqual(result.results.map(entry => [entry.tab, entry.expiredRowCount]), [['metrics', 1], ['coverage_by_dir', 3]]);
  assert.ok(!state.requests.some(entry => entry.method !== 'GET'));
  assert.ok(logs.some(line => /gate_runs: no such tab; skipped/.test(line)));
  assert.ok(logs.some(line => /no retention for scratch/.test(line)));
});

test('applying deletes each tab\'s expired rows bottom-up, one batch per tab', async () => {
  const { state, run } = sheetsFixture();
  const result = await run({ dryRun: false });
  assert.equal(result.applied, true);
  assert.deepEqual(result.results.map(entry => entry.deletedRowCount), [1, 3]);
  assert.deepEqual(state.batchUpdates.map(body => body.requests), [
    [{ deleteDimension: { range: { sheetId: 5, dimension: 'ROWS', startIndex: 1, endIndex: 2 } } }],
    [{ deleteDimension: { range: { sheetId: 91, dimension: 'ROWS', startIndex: 5, endIndex: 6 } } },
      { deleteDimension: { range: { sheetId: 91, dimension: 'ROWS', startIndex: 1, endIndex: 3 } } }]]);
  assert.deepEqual(state.columns.coverage_by_dir, ['', 'sometime last summer', KEPT, RECENT]);
});

test('rows that moved between the read and the delete are refused', async () => {
  const { state, run } = sheetsFixture({ metrics: [RECENT] });
  // The first coverage read plans; the second verifies. A hand edit inserts a
  // row above the expired block in between.
  let reads = 0;
  state.verifying = true;
  state.onVerify = tab => { if (tab === 'coverage_by_dir' && ++reads === 2) state.columns.coverage_by_dir.unshift(RECENT); };
  await assert.rejects(run({ dryRun: false }), /changed between the read and the delete/);
  assert.equal(state.batchUpdates.length, 0);
});

test('a rate-limited read waits and tries again instead of failing the run', async () => {
  const { state, run } = sheetsFixture({ failFirst: 2 });
  const result = await run();
  assert.equal(result.results.length, 2);
  assert.deepEqual(state.sleeps, [5_000, 10_000]);
});

test('a write that fails with a server error is never sent twice', async () => {
  const calls = [];
  const sheets = createSheetsClient({ sheetId: 'sheet-id', token: 't', sleep: async () => {},
    request: async (url, options) => { calls.push(options.method); return new Response('{}', { status: 503 }); } });
  await assert.rejects(sheets.call(':batchUpdate', 'POST', { requests: [] }), /failed with 503/);
  assert.deepEqual(calls, ['POST']);
});

test('the headroom check fails when the workbook is still near the cell limit', async () => {
  const { headroom } = sheetsFixture();
  const ok = await headroom();
  assert.ok(ok.totalCells < ok.ceiling);
  const crowded = sheetsFixture({ coverage: Array(Math.ceil(WORKBOOK_CELL_LIMIT * 0.8 / DETAIL_HEADER.length)).fill(RECENT) });
  await assert.rejects(crowded.headroom(), /above 80% of the 20000000 limit/);
});

test('missing configuration fails before any request', async () => {
  const request = async () => assert.fail('no request expected');
  await assert.rejects(runTestMetricsRetention({ env: {}, token: 'sheets-token', request }), /TEST_METRICS_SHEET_ID is required/);
  await assert.rejects(runTestMetricsRetention({ env: { TEST_METRICS_SHEET_ID: 'sheet-id' }, request }), /GOOGLE_SA_KEY is required/);
  await assert.rejects(checkTestMetricsHeadroom({ env: { TEST_METRICS_SHEET_ID: 'sheet-id' }, request }), /GOOGLE_SA_KEY is required/);
});

test('column letters run past Z', () => {
  assert.deepEqual([1, 17, 26, 27, 28, 52, 53].map(columnLetter), ['A', 'Q', 'Z', 'AA', 'AB', 'AZ', 'BA']);
});

test('only pushes to main record per-directory coverage rows', () => {
  const env = (event, ref, detail = '1') => ({ GITHUB_EVENT_NAME: event, GITHUB_REF_NAME: ref, TEST_METRICS_DETAIL: detail });
  assert.equal(recordsCoverageDetail(env('push', 'main')), true);
  assert.equal(recordsCoverageDetail(env('push', 'main', '')), false);
  assert.equal(recordsCoverageDetail(env('push', 'develop')), false);
  assert.equal(recordsCoverageDetail(env('pull_request', '4494/merge')), false);
  assert.equal(recordsCoverageDetail(env('workflow_dispatch', 'main')), false);
  assert.equal(recordsCoverageDetail({ TEST_METRICS_DETAIL: '1' }), false);
});

test('one workflow trims the delete-only tabs, then archives browser rows, then checks headroom', () => {
  const workflow = yaml.load(readFileSync('.github/workflows/test-metrics-retention.yml', 'utf8'));
  assert.deepEqual(workflow.on.schedule, [{ cron: '10 6 * * 0' }]);
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, true);
  assert.equal(workflow.concurrency.group, 'test-metrics-retention');
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  // CI health is tracked in the test-metrics sheet, never as GitHub issues.
  assert.equal(workflow.permissions.issues, undefined);
  const job = workflow.jobs.retain;
  assert.match(job.env.RETENTION_MODE, /inputs\.dry_run.*--dry-run.*--apply/s);
  assert.equal(job.env.GOOGLE_SA_KEY, '${{ secrets.TEST_METRICS_GOOGLE_SA_KEY }}');
  assert.equal(job.env.TEST_METRICS_SHEET_ID, '${{ vars.TEST_METRICS_SHEET_ID }}');
  const runs = job.steps.filter(step => step.run).map(step => step.run);
  assert.match(runs[0], /test-metrics-retention\.mjs "\$RETENTION_MODE"/);
  assert.match(runs[1], /browser-metrics-retention\.mjs "\$RETENTION_MODE"/);
  assert.match(runs[2], /test-metrics-retention\.mjs --headroom/);
  const notice = job.steps.at(-1);
  assert.equal(notice.if, 'failure()');
  assert.match(notice.run, /scripts\/record-workflow-health\.mjs/);
  assert.equal(notice.env.WORKFLOW_HEALTH_CONCLUSION, '${{ job.status }}');
});

test('the documented retention windows are the ones the code enforces', () => {
  const reference = readFileSync('docs/reference/test-metrics.md', 'utf8');
  assert.match(reference, /test-metrics-retention\.mjs/);
  for (const policy of testMetricsRetentionPolicies({})) {
    assert.match(reference, new RegExp(`\`${policy.tab}\` \\| ${policy.days} days`), policy.tab);
  }
});
