import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '../../..');

const SCAN_ROOTS = [
  resolve(repoRoot, 'packages/billing/src'),
  resolve(repoRoot, 'server/src/lib/api'),
  resolve(repoRoot, 'shared/workflow'),
];

const ALLOWLIST_NO_RESOLVER = new Set([
  // Low-level persistence DAO receives already-resolved invoice fields from its callers.
  'packages/billing/src/models/invoice.ts',
  // AlgaPay refund flows write credit notes, which have no payment terms.
  'packages/billing/src/services/algapay/issueRefundCredit.ts',
  'packages/billing/src/services/algapay/consumedRefundCorrection.ts',
]);

function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules' || entry === 'dist') continue;
      results.push(...walkSourceFiles(full));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry)) continue;
    if (/\.(test|spec)\.(ts|tsx)$/.test(entry)) continue;
    results.push(full);
  }
  return results;
}

const INVOICE_INSERT_RE = /['"]invoices['"]\s*\)[\s\S]{0,120}?\.insert\s*\(/;
const DIRECT_SERVER_CLOCK_FOR_INVOICE_FIELD_RE =
  /\b(?:invoice_date|due_date)\s*:\s*[^,\n}]*(?:Temporal\.Now\.plainDateISO\s*\(|new\s+Date\s*\(\s*\)\.toISOString\s*\()/g;
const SERVER_CLOCK_VAR_RE =
  /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*(?:Temporal\.Now\.plainDateISO\s*\(|new\s+Date\s*\(\s*\)\.toISOString\s*\()/g;

describe('static guard: invoice creation paths must not use server UTC clock for invoice_date or due_date', () => {
  const invoiceCreatingFiles = SCAN_ROOTS.flatMap(walkSourceFiles).filter((filePath) =>
    INVOICE_INSERT_RE.test(readFileSync(filePath, 'utf8')),
  );

  it('finds the expected invoice-creating files under the scan roots', () => {
    expect(invoiceCreatingFiles.length).toBeGreaterThanOrEqual(8);
    expect(invoiceCreatingFiles.map((filePath) => relative(repoRoot, filePath)))
      .toContain('shared/workflow/runtime/actions/businessOperations/crmWorkerDal.ts');
  });

  it('no invoice-creating file assigns Temporal.Now.plainDateISO() or new Date().toISOString() to invoice_date or due_date', () => {
    const violations: string[] = [];

    for (const filePath of invoiceCreatingFiles) {
      const rel = relative(repoRoot, filePath);
      const source = readFileSync(filePath, 'utf8');

      // 1. Direct inline clock reads in invoice_date / due_date properties.
      for (const match of source.matchAll(DIRECT_SERVER_CLOCK_FOR_INVOICE_FIELD_RE)) {
        violations.push(`${rel}: direct server-clock expression in "${match[0].trim()}"`);
      }

      // 2. Local variable assigned from server UTC clock and then used for invoice_date / due_date.
      const clockVars = new Set<string>();
      for (const match of source.matchAll(SERVER_CLOCK_VAR_RE)) {
        clockVars.add(match[1]);
      }
      for (const varName of clockVars) {
        const useRe = new RegExp(`\\b(?:invoice_date|due_date)\\s*:\\s*${varName}\\b`, 'g');
        for (const useMatch of source.matchAll(useRe)) {
          violations.push(
            `${rel}: server-clock variable "${varName}" passed to "${useMatch[0].trim()}"`,
          );
        }
      }

      // 3. Every non-allowlisted invoice-creating file must route through resolveInvoiceDates.
      if (!ALLOWLIST_NO_RESOLVER.has(rel) && !source.includes('resolveInvoiceDates')) {
        violations.push(`${rel}: inserts into 'invoices' without calling resolveInvoiceDates`);
      }
    }

    expect(violations, violations.join('\n')).toEqual([]);
  });
});
