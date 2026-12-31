import assert from 'node:assert/strict';
import { DETAIL_HEADER, HEADER as METRICS_HEADER } from '../record-test-metrics.mjs';
import { FLAKY_TESTS_HEADER, FLAKY_TESTS_TAB } from '../record-flaky-tests.mjs';
import { WORKFLOW_HEALTH_HEADER, WORKFLOW_HEALTH_TAB } from '../record-workflow-health.mjs';
import { HEADER as I18N_HEADER } from '../record-i18n-metrics.mjs';
import { GATE_HEADER } from './gate-metrics.mjs';
import { BROWSER_WEEKLY_HEADER, isoWeekStart } from './browser-metrics-retention.mjs';

export const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

// Google refuses any write that would take a workbook past this many cells,
// counted over every tab's allocated grid, filled or not.
export const WORKBOOK_CELL_LIMIT = 20_000_000;
// After retention the workbook must sit below this share of the limit, or the
// run fails and the next append failure is announced a week early.
export const WORKBOOK_HEADROOM_RATIO = 0.8;

// Raw per-row detail (one row per directory, journey or locale) is kept for a
// month: it answers "what does it look like now", and the per-run totals on
// `metrics` carry the trend. Per-run rows are kept for a quarter. Weekly
// summaries are tiny and kept for a year.
export const DETAIL_RETENTION_DAYS = 30;
export const RUN_RETENTION_DAYS = 90;
export const SUMMARY_RETENTION_DAYS = 365;

// An ISO week label ("2026-W38") ages from the end of its week, so a summary is
// kept until its whole week is past the window.
function isoWeekEnd(value) {
  const match = typeof value === 'string' ? /^(\d{4})-W(\d{2})$/.exec(value) : null;
  if (!match) return NaN;
  const firstMonday = isoWeekStart(Date.UTC(Number(match[1]), 0, 4));
  return firstMonday + Number(match[2]) * WEEK_MS;
}

const isoTimestamp = value => (typeof value === 'string' ? Date.parse(value) : NaN);

// Every tab the CI writes to the test-metrics workbook, except browser_readiness,
// whose own job archives weekly summaries before deleting
// (scripts/browser-metrics-retention.mjs). Column A of each tab is the row's
// timestamp. The tab names follow the same env overrides as the writers.
export function testMetricsRetentionPolicies(env = process.env) {
  return [
    { tab: env.TEST_METRICS_SHEET_TAB || 'metrics', header: METRICS_HEADER, days: RUN_RETENTION_DAYS },
    // The first 13 headings are the original schema; later ones were appended.
    { tab: 'coverage_by_dir', header: DETAIL_HEADER, days: DETAIL_RETENTION_DAYS },
    { tab: env.GATE_METRICS_SHEET_TAB || 'gate_runs', header: GATE_HEADER, days: RUN_RETENTION_DAYS },
    { tab: env.I18N_METRICS_SHEET_TAB || 'i18n_locale_quality', header: I18N_HEADER, days: DETAIL_RETENTION_DAYS },
    { tab: WORKFLOW_HEALTH_TAB, header: WORKFLOW_HEALTH_HEADER, days: RUN_RETENTION_DAYS },
    { tab: FLAKY_TESTS_TAB, header: FLAKY_TESTS_HEADER, days: RUN_RETENTION_DAYS },
    { tab: 'browser_readiness_weekly', header: BROWSER_WEEKLY_HEADER, days: SUMMARY_RETENTION_DAYS, rowAge: isoWeekEnd },
  ];
}

// The same rule the writers apply before appending: every heading the tab has
// must match the code's heading in that position. A shorter legacy prefix and
// user-added trailing columns are both accepted; a reordered or foreign header
// stops the plan rather than deleting by guessed column positions.
function assertHeader(tab, header, expected) {
  assert.ok(Array.isArray(header) && header.length > 0, `Expected the ${tab} header row`);
  const overlap = Math.min(header.length, expected.length);
  assert.deepEqual(header.slice(0, overlap), expected.slice(0, overlap), `Expected the versioned ${tab} header`);
}

// `header` is grid row 1 and `column` is column A from grid row 2 down, so
// index 0 is grid row 2. Returns bottom-up deleteDimension ranges; it writes
// nothing.
export function planTabRetention({ policy, header, column, now = Date.now() }) {
  assertHeader(policy.tab, header, policy.header);
  assert.ok(Array.isArray(column), `Expected the ${policy.tab} timestamp column`);
  assert.ok(Number.isSafeInteger(now) && now > 0, 'Expected a current time in milliseconds');
  const cutoff = now - policy.days * DAY_MS;
  const rowAge = policy.rowAge ?? isoTimestamp;
  const expired = [];
  let retainedRowCount = 0, unreadableTimestampCount = 0;
  column.forEach((value, index) => {
    // Allocated empty rows are left to a manual grid trim rather than deleted here.
    if (value === undefined || value === null || value === '') return;
    const timestamp = rowAge(value);
    // An unreadable timestamp cannot be proven to be outside the window, so the
    // row stays: refuse to delete rather than guess its age.
    if (Number.isNaN(timestamp)) { unreadableTimestampCount++; return; }
    if (timestamp >= cutoff) { retainedRowCount++; return; }
    expired.push({ number: index + 2, value });
  });
  // deleteDimension indices are zero-based and end-exclusive. Blocks are emitted
  // bottom-up so applying them in order cannot shift a later block's rows.
  const deletions = [];
  for (const row of expired) {
    const last = deletions.at(-1);
    if (last && row.number === last.endIndex + 1) { last.endIndex = row.number; last.values.push(row.value); }
    else deletions.push({ startIndex: row.number - 1, endIndex: row.number, values: [row.value] });
  }
  deletions.reverse();
  return { retainedRowCount, expiredRowCount: expired.length, unreadableTimestampCount, deletions };
}
