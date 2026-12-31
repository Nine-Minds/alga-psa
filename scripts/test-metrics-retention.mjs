#!/usr/bin/env node
/**
 * Delete rows past each tab's retention window across the test-metrics
 * workbook (--apply), or check the workbook has headroom under Google's cell
 * limit (--headroom).
 *
 * Inputs (env):
 *   GOOGLE_SA_KEY          service-account key JSON (raw or base64), write scope
 *   TEST_METRICS_SHEET_ID  spreadsheet id from the sheet URL
 *
 * Dry run is the default; pass --apply to write. See
 * docs/reference/test-metrics.md for the retention policy.
 */
import { pathToFileURL } from 'node:url';
import { getAccessToken, parseServiceAccountKey } from './record-test-metrics.mjs';
import { columnLetter, createSheetsClient } from './lib/sheets-client.mjs';
import { WORKBOOK_CELL_LIMIT, WORKBOOK_HEADROOM_RATIO, planTabRetention,
  testMetricsRetentionPolicies } from './lib/test-metrics-retention.mjs';

// Only column A is read, so a chunk this size stays a small response.
const CHUNK_ROWS = 50_000;

const cellsOf = tab => (tab.gridProperties?.rowCount ?? 0) * (tab.gridProperties?.columnCount ?? 0);

export async function runTestMetricsRetention({ env = process.env, dryRun = true, now = Date.now(),
  request = fetch, sleep, token, log = console.log } = {}) {
  const sheetId = env.TEST_METRICS_SHEET_ID;
  if (!sheetId) throw new Error('TEST_METRICS_SHEET_ID is required');
  if (token === undefined) {
    if (!env.GOOGLE_SA_KEY) throw new Error('GOOGLE_SA_KEY is required');
    token = await getAccessToken(parseServiceAccountKey(env.GOOGLE_SA_KEY));
  }
  const sheets = createSheetsClient({ sheetId, token, request, ...(sleep ? { sleep } : {}) });
  // Column A for grid rows first..last, one entry per row, '' for a blank row.
  const readColumnA = async (tab, first, last) => {
    const column = [];
    for (let start = first; start <= last; start += CHUNK_ROWS) {
      const end = Math.min(start + CHUNK_ROWS - 1, last);
      const rows = (await sheets.readRange(`'${tab}'!A${start}:A${end}`)).values ?? [];
      for (let offset = 0; offset < end - start + 1; offset++) column.push(rows[offset]?.[0] ?? '');
    }
    return column;
  };

  const before = await sheets.tabs();
  const totalBefore = before.reduce((sum, tab) => sum + cellsOf(tab), 0);
  log(`test-metrics-retention: workbook holds ${totalBefore} of ${WORKBOOK_CELL_LIMIT} cells.`);
  for (const tab of [...before].sort((a, b) => cellsOf(b) - cellsOf(a))) {
    log(`  ${tab.title}: ${tab.gridProperties?.rowCount ?? 0} rows x ${tab.gridProperties?.columnCount ?? 0} columns = ${cellsOf(tab)} cells`);
  }

  const policies = testMetricsRetentionPolicies(env);
  const managed = new Set([...policies.map(policy => policy.tab), 'browser_readiness']);
  const unmanaged = before.filter(tab => !managed.has(tab.title)).map(tab => tab.title);
  if (unmanaged.length) log(`test-metrics-retention: no retention for ${unmanaged.join(', ')}; delete or add a policy.`);

  const results = [];
  for (const policy of policies) {
    const matches = before.filter(tab => tab.title === policy.tab);
    if (matches.length === 0) { log(`test-metrics-retention: ${policy.tab}: no such tab; skipped.`); continue; }
    if (matches.length > 1) throw new Error(`expected exactly one "${policy.tab}" tab`);
    const { sheetId: gridId, gridProperties } = matches[0];
    if (!Number.isSafeInteger(gridId) || !Number.isSafeInteger(gridProperties?.rowCount)) {
      throw new Error(`could not read "${policy.tab}" grid properties`);
    }
    const { rowCount } = gridProperties;
    const header = (await sheets.readRange(`'${policy.tab}'!A1:${columnLetter(Math.max(policy.header.length, gridProperties.columnCount ?? 0))}1`)).values?.[0] ?? [];
    const column = rowCount > 1 ? await readColumnA(policy.tab, 2, rowCount) : [];
    const plan = planTabRetention({ policy, header, column, now });
    log(`test-metrics-retention: ${policy.tab}: window ${policy.days} days; ${plan.expiredRowCount} rows past it in `
      + `${plan.deletions.length} blocks; ${plan.retainedRowCount} stay.`);
    if (plan.unreadableTimestampCount) {
      log(`test-metrics-retention: ${policy.tab}: ${plan.unreadableTimestampCount} rows have an unreadable timestamp and are never deleted.`);
    }
    const result = { tab: policy.tab, ...plan, deletedRowCount: 0 };
    results.push(result);
    if (dryRun || !plan.deletions.length) continue;
    // Concurrent appends land below these rows and cannot move them, but an
    // insert or hand edit can. Re-read exactly the rows about to be deleted and
    // refuse unless every value still matches the plan.
    for (const block of plan.deletions) {
      const observed = await readColumnA(policy.tab, block.startIndex + 1, block.endIndex);
      if (observed.length !== block.values.length || observed.some((value, index) => value !== block.values[index])) {
        throw new Error(`${policy.tab} rows ${block.startIndex + 1}-${block.endIndex} changed between the read and the delete; refusing to delete`);
      }
    }
    await sheets.call(':batchUpdate', 'POST', { requests: plan.deletions.map(block => ({
      deleteDimension: { range: { sheetId: gridId, dimension: 'ROWS', startIndex: block.startIndex, endIndex: block.endIndex } },
    })) });
    result.deletedRowCount = plan.expiredRowCount;
    log(`test-metrics-retention: ${policy.tab}: deleted ${plan.expiredRowCount} rows.`);
  }

  if (dryRun) log('test-metrics-retention: dry run; nothing was written.');
  return { applied: !dryRun, results, totalCellsBefore: totalBefore };
}

// Run after every retention step: a workbook that is still near the limit fails
// here, a week before the appends would start failing.
export async function checkTestMetricsHeadroom({ env = process.env, request = fetch, sleep, token, log = console.log } = {}) {
  const sheetId = env.TEST_METRICS_SHEET_ID;
  if (!sheetId) throw new Error('TEST_METRICS_SHEET_ID is required');
  if (token === undefined) {
    if (!env.GOOGLE_SA_KEY) throw new Error('GOOGLE_SA_KEY is required');
    token = await getAccessToken(parseServiceAccountKey(env.GOOGLE_SA_KEY));
  }
  const sheets = createSheetsClient({ sheetId, token, request, ...(sleep ? { sleep } : {}) });
  const total = (await sheets.tabs()).reduce((sum, tab) => sum + cellsOf(tab), 0);
  const ceiling = WORKBOOK_CELL_LIMIT * WORKBOOK_HEADROOM_RATIO;
  log(`test-metrics-retention: workbook holds ${total} of ${WORKBOOK_CELL_LIMIT} cells; ceiling ${ceiling}.`);
  if (total > ceiling) {
    throw new Error(`workbook holds ${total} cells, above ${WORKBOOK_HEADROOM_RATIO * 100}% of the `
      + `${WORKBOOK_CELL_LIMIT} limit; shorten a window or move a tab out`);
  }
  return { totalCells: total, ceiling };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.includes('--headroom')) await checkTestMetricsHeadroom();
    else await runTestMetricsRetention({ dryRun: process.argv.includes('--dry-run') || !process.argv.includes('--apply') });
  } catch (error) {
    console.error(`test-metrics-retention: ${error.message}`);
    process.exitCode = 1;
  }
}
