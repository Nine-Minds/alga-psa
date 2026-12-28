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
      expect(source, path).not.toMatch(/\b(?:function|const|let)\s+toCsv\b/);
      expect(source, path).not.toMatch(/\.replace(?:All)?\(\s*(?:\/"\/g|['"]"['"])\s*,\s*['"]""['"]\s*\)/);
    }
  });

  it.each([
    ['packages/billing/src/services/accountingCsv.ts', 'unparseCSV'],
    ['packages/billing/src/actions/priceBookActions.ts', 'serializeCsvRow'],
    ['packages/tickets/src/actions/ticketExportActions.ts', 'serializeCsvRow'],
    ['packages/projects/src/actions/projectTaskExportActions.ts', 'serializeCsvRow'],
    ['packages/clients/src/actions/clientActions.ts', 'unparseCSV'],
    ['packages/clients/src/actions/contact-actions/contactActions.tsx', 'unparseCSV'],
    ['packages/clients/src/components/clients/command-center/ClientSoftwareView.tsx', 'unparseCSV'],
    ['packages/integrations/src/services/xeroCsvClientSyncService.ts', 'unparseCSV'],
    ['packages/inventory/src/components/StockUnitsManager.tsx', 'serializeCsvRow'],
    ['packages/client-portal/src/components/billing/usageExportCsv.ts', 'serializeCsvRow'],
    ['packages/jobs/src/lib/migrations/csvBundle.ts', 'serializeCsvCell'],
    ['packages/jobs/src/lib/migrations/MigrationReportService.ts', 'unparseCSV'],
    ['packages/ui/src/lib/csv.ts', 'serializeCsvRow'],
    ['server/src/lib/utils/csvParser.ts', 'unparseCSV'],
    ['server/src/lib/actions/coManagedTicketQueueActions.ts', 'unparseCSV'],
    ['server/src/lib/migrations/migrationActions.ts', 'serializeCsvRow'],
    ['server/src/lib/migrations/priceBookImportActions.ts', 'serializeCsvRow'],
    ['server/src/app/api/migrations/[jobId]/report/route.ts', 'serializeCsvRow'],
    ['server/src/lib/api/controllers/ApiAssetController.ts', 'unparseCSV'],
    ['server/src/lib/api/controllers/ApiInvoiceController.ts', 'unparseCSV'],
    ['server/src/lib/api/controllers/ApiProjectController.ts', 'unparseCSV'],
    ['server/src/lib/api/controllers/ApiTimeSheetController.ts', 'unparseCSV'],
    ['server/src/lib/api/services/ContactService.ts', 'serializeCsvRow'],
    ['server/src/lib/api/services/ProjectService.ts', 'unparseCSV'],
    ['server/src/lib/api/services/TimeEntryService.ts', 'serializeCsvRow'],
    ['ee/packages/workflows/src/actions/workflow-audit-csv.ts', 'serializeCsvRow'],
    ['ee/packages/workflows/src/actions/workflow-runtime-v2-actions.ts', 'serializeCsvRow'],
    ['ee/server/src/components/settings/billing/StripeCustomerImport.tsx', 'serializeCsvRow'],
    ['ee/server/src/components/settings/integrations/entra/entraConsoleModel.ts', 'serializeCsvRow'],
  ])('%s uses the shared %s entry point', (file, serializer) => {
    const source = readFileSync(`${root}${file}`, 'utf8');
    if (file.endsWith('coManagedTicketQueueActions.ts')) {
      expect(source).toContain("import { unparseCSV } from '../utils/csvParser'");
      expect(source).toContain('unparseCSV(rows, fields)');
      return;
    }
    expect(source).toMatch(new RegExp(`(?:import|export)\\s*\\{[^}]*\\b${serializer}\\b[^}]*} from ['"]@alga-psa/core(?:/csvParser)?['"]`));
    if (file !== 'server/src/lib/utils/csvParser.ts') expect(source).toContain(`${serializer}(`);
  });

});
