import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseCSV } from '@alga-psa/core/csvParser';
import { toCsv } from '@alga-psa/ui/lib/csv';
import { buildSpendByProfileCsv } from '../../src/lib/SpendByBillingProfileReportCsv';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

describe('formula-safe CSV at export boundaries', () => {
  it.each(['=', '+', '-', '@', '\t', '\r'])('exports profile text starting with %j and retains the negative net', (prefix) => {
    const profileName = `${prefix}Office, "Central"`;
    const document = buildSpendByProfileCsv({
      rows: [{
        profileName,
        billingProfileId: 'profile',
        chargeCount: 1,
        netAmount: -250,
        taxAmount: 0,
        total: -250,
        clientDefaultFallbackAmount: 0,
      }],
    } as Parameters<typeof buildSpendByProfileCsv>[0], { start: '2026-04-01', end: '2026-04-30' },
    (key, options) => String(options?.defaultValue ?? key));
    const [, row] = parseCSV(toCsv(document)) as string[][];
    expect(row).toEqual([`'${profileName}`, '1', '-2.50', '0.00', '-2.50', '0.00']);
  });

  it('keeps quote escaping in core across the billing, ticket and accounting export trees', () => {
    const paths = execFileSync('git', ['ls-files', 'packages/billing/src', 'packages/tickets/src',
      'server/src/app/api/v1/accounting-exports'], { cwd: root, encoding: 'utf8' }).trim().split('\n');
    for (const path of paths) {
      if (!/\.tsx?$/.test(path) || /\.(?:test|spec)\./.test(path)) continue;
      const source = readFileSync(`${root}${path}`, 'utf8');
      if (!/(?:csv|export|report)/i.test(path) && !/[Tt]ext\/csv|\bcsvData\b|\bcsvContent\b/.test(source)) continue;
      expect(source, path).not.toMatch(/\.replace(?:All)?\(\s*(?:\/"\/g|['"]"['"])\s*,\s*['"]""['"]\s*\)/);
    }

  });
});
