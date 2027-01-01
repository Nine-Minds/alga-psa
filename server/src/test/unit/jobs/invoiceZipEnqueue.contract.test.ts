/**
 * The invoice ZIP job is queued from one place, the server action that applies
 * the invoice access rules. A new way to reach it needs its own review, so this
 * test fails until it is listed here.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { globSync } from 'tinyglobby';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../..');
const sourcesIn = (patterns: string[]) => globSync(patterns, {
  cwd: repoRoot,
  ignore: ['**/node_modules/**', '**/dist/**', '**/.next*/**', '**/*.{test,spec}.*', '**/test/**', '**/__tests__/**'],
});
const matching = (files: string[], pattern: RegExp) =>
  files.filter((file) => pattern.test(readFileSync(path.join(repoRoot, file), 'utf8'))).sort();

describe('invoice ZIP job entry points', () => {
  it('is queued only by the invoice job actions', () => {
    const files = sourcesIn([
      'server/src/**/*.{ts,tsx}',
      'ee/server/src/**/*.{ts,tsx}',
      'ee/temporal-workflows/src/**/*.ts',
      'packages/**/*.{ts,tsx}',
      'shared/**/*.ts',
      'services/**/*.ts',
    ]);
    // Any call that names the job as its first argument, other than registration.
    const queues = /\b(?:enqueue\w*|schedule\w*Job\w*)\s*(?:<[^>]*>)?\(\s*['"`]invoice_zip['"`]/;

    expect(matching(files, queues)).toEqual(['packages/billing/src/actions/invoiceJobActions.ts']);
  });

  it('is not reachable from the REST API', () => {
    const files = sourcesIn(['server/src/app/api/**/*.{ts,tsx}', 'server/src/lib/api/**/*.{ts,tsx}']);

    expect(files.length).toBeGreaterThan(0);
    expect(matching(files, /scheduleInvoiceZipAction|invoice_zip/)).toEqual([]);
  });
});
