import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AR_AGING_BUCKET_KEYS,
  buildArAgingSections,
  reportAgingBucketFor,
} from '@alga-psa/shared/billingClients/arAgingReport';

/**
 * Source contract: the AR aging screen is a `'use client'` component, so every
 * value it imports lands in the browser bundle.
 *
 * `shared/billingClients/billingProfileAr.ts` imports `@alga-psa/db`, which
 * reaches knex and from there `fs`, `module`, `node:stream` and
 * `node:async_hooks` — none of which Next polyfills. A value import from it
 * fails `next build` with "Module not found: Can't resolve 'fs'" for the whole
 * app, not only this route, which is why the bucket list lives in the
 * import-free `arAgingReport.ts` instead. Same invariant the ticket field
 * reference data hook is pinned to.
 */

const read = (rel: string) => readFileSync(path.resolve(__dirname, rel), 'utf8');
const screen = read('../src/components/reports/ArAgingReport.tsx');
const csv = read('../src/components/reports/arAgingCsv.ts');
// Comments are stripped so the header may legitimately name the modules it avoids.
const pure = read('../../../shared/billingClients/arAgingReport.ts')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

describe('AR aging report client bundle safety', () => {
  it("the screen is a 'use client' module", () => {
    expect(screen.trimStart().startsWith("'use client'")).toBe(true);
  });

  it('the screen imports the pure arAgingReport module, never billingProfileAr or a DB module', () => {
    expect(screen).toMatch(/['"]@alga-psa\/shared\/billingClients\/arAgingReport['"]/);
    expect(screen).not.toMatch(/['"]@alga-psa\/shared\/billingClients\/billingProfileAr['"]/);
    expect(screen).not.toMatch(/['"]@alga-psa\/db(\/[^'"]*)?['"]/);
    expect(screen).not.toMatch(/['"]knex['"]/);
  });

  it('the CSV builder keeps the same rule', () => {
    expect(csv).toMatch(/['"]@alga-psa\/shared\/billingClients\/arAgingReport['"]/);
    expect(csv).not.toMatch(/billingProfileAr/);
  });

  it('arAgingReport.ts has no imports at all (no db, knex, node builtins)', () => {
    expect(pure).not.toMatch(/^\s*import\s/m);
    expect(pure).not.toMatch(/from\s+['"]/);
    expect(pure).not.toMatch(/require\(/);
    expect(pure).not.toMatch(/@alga-psa\/db|knex|node:/);
  });

  it('still exports a working ager, so the move did not hollow it out', () => {
    expect(AR_AGING_BUCKET_KEYS).toEqual(['current', 'd1To30', 'd31To60', 'd61To90', 'd90Plus']);
    const asOf = Date.UTC(2026, 5, 30);
    expect(reportAgingBucketFor('2026-06-20', asOf)).toBe('d1To30');
    const [section] = buildArAgingSections(
      [
        {
          invoiceId: 'inv-1',
          invoiceNumber: 'INV-1',
          clientId: 'client-1',
          clientName: 'Acme',
          currencyCode: 'USD',
          dueDate: '2026-06-20',
          totalAmount: 10_000,
          creditApplied: 0,
          paidAmount: 0,
        },
      ],
      asOf,
    );
    expect(section.totals.d1To30).toBe(10_000);
  });
});
