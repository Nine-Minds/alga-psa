import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getVisibleIntegrationCategoryIds } from '@alga-psa/integrations/lib/calendarAvailability';
import { isReservedInboundWebhookIntegrationType } from 'server/src/lib/inboundWebhooks/reservedIntegrationTypes';
import {
  SALESBUILDR_APPLY_JOB, SALESBUILDR_INBOUND_STATUSES, SALESBUILDR_OPPORTUNITY_CODES, SALESBUILDR_ORDER_CODES, SALESBUILDR_PHASES, SALESBUILDR_RECORD_STATUSES, SALESBUILDR_STEP_CODES, SALESBUILDR_SYNC_JOB, type SalesbuildrErrorCode,
} from '@alga-psa/ee-salesbuildr/lib/contracts';

const root = path.resolve(__dirname, '../../../../../../..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const sources = (directory: string): string[] => fs.readdirSync(path.join(root, directory), { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? sources(`${directory}/${entry.name}`) : [`${directory}/${entry.name}`]));

describe('where the work runs', () => {
  const worker = read('ee/temporal-workflows/src/activities/job-activities.ts');

  it('runs the job natively in the worker and never forwards it', () => {
    expect(worker).toContain('registerJobHandlerForActivities(SALESBUILDR_SYNC_JOB');
    expect(worker).not.toMatch(/registerForwardedJobHandler\(\s*(SALESBUILDR_SYNC_JOB|'salesbuildr-sync')/);
    expect(worker).toContain('selfTenantedJobHandlers.add(SALESBUILDR_SYNC_JOB)');
  });

  it('gives the server an entry that refuses to do the work', () => {
    const server = read('server/src/lib/jobs/registerAllHandlers.ts');
    expect(server).toContain(`name: '${SALESBUILDR_SYNC_JOB}'`);
    expect(server).toContain('salesbuildr-sync runs in the Temporal worker');
    expect(server).not.toContain('runSalesbuildrSyncJob');
  });

  it('forwards the second half to the server, which owns the only handler that writes AlgaPSA records', () => {
    expect(worker).toMatch(/registerJobHandlerForActivities\(\s*SALESBUILDR_APPLY_JOB,\s*forwardJobToServerAndAwait\(\s*SALESBUILDR_APPLY_JOB/);
    expect(read('server/src/lib/jobs/registerAllHandlers.ts')).toContain('name: SALESBUILDR_APPLY_JOB,');
    expect(read('server/src/lib/jobs/handlers/salesbuildrApplyHandler.ts')).toContain(`'${SALESBUILDR_APPLY_JOB}'`);
    for (const file of sources('ee/packages/salesbuildr/src')) expect(read(file), file).not.toMatch(/orderedQuoteImport|opportunities\/lib/);
  });

  it('fails the worker build and image when the job cannot load', () => {
    expect(read('ee/temporal-workflows/package.json')).toContain('npm run verify:salesbuildr-build');
    const dockerfile = read('ee/temporal-workflows/Dockerfile');
    expect(dockerfile.match(/node scripts\/verify-salesbuildr-build\.mjs/g)).toHaveLength(2);
    expect(dockerfile).toContain('COPY ee/packages/salesbuildr/ /app/ee/packages/salesbuildr/');
  });

  it('keeps Next.js and server actions out of the package', () => {
    for (const file of sources('ee/packages/salesbuildr/src')) {
      const source = read(file);
      expect(source, file).not.toMatch(/^\s*['"]use server['"]/m);
      expect(source, file).not.toMatch(/from ['"](next(\/|['"])|server\/|@\/|@enterprise)/);
    }
  });
});

describe('editions', () => {
  it('shows the category in Enterprise only', () => {
    expect(getVisibleIntegrationCategoryIds(true)).toContain('sales-quoting');
    expect(getVisibleIntegrationCategoryIds(false)).not.toContain('sales-quoting');
  });

  it('never names the Enterprise table in shared code', () => {
    const allowed = ['packages/db/src/lib/tenantTableManifest.ts', 'packages/db/src/lib/tenantTableMetadata.ts', 'packages/db/src/lib/tenantTableForeignKeys.ts'];
    for (const directory of ['packages/jobs/src', 'packages/integrations/src', 'packages/ee/src', 'packages/db/src', 'server/src/lib', 'shared/lib']) {
      for (const file of sources(directory)) {
        if (/\.(ts|tsx)$/.test(file) && !allowed.includes(file)) expect(read(file).includes('salesbuildr_integrations'), file).toBe(false);
      }
    }
  });
});

it('adds the webhook and no other route', () => {
  const routes = [...sources('server/src/app/api'), ...sources('ee/server/src/app/api')].filter((file) => /salesbuildr/i.test(file));
  expect(routes).toEqual(['server/src/app/api/webhooks/salesbuildr/route.ts', 'ee/server/src/app/api/webhooks/salesbuildr/route.ts']);
  expect(isReservedInboundWebhookIntegrationType('salesbuildr')).toBe(true);
});

describe('text', () => {
  const locales = fs.readdirSync(path.join(root, 'server/public/locales'));
  const integrations = (locale: string) => JSON.parse(read(`server/public/locales/${locale}/msp/integrations.json`)).integrations.salesbuildr;

  it('translates every error code, status and issue the code can produce', () => {
    const codes: Record<SalesbuildrErrorCode, true> = {
      not_configured: true, invalid_host: true, invalid_settings: true, missing_api_key: true, unauthorized: true, forbidden: true, not_found: true,
      rate_limited: true, rejected: true, unavailable: true, address_refused: true, bad_response: true, conflict: true, already_running: true,
      configuration_changed: true, inactive: true, tier: true, cancelled: true, internal: true,
    };
    const en = integrations('en');
    expect(Object.keys(en.errors).sort()).toEqual(Object.keys(codes).sort());
    expect(Object.keys(en.records.statuses).sort()).toEqual([...SALESBUILDR_RECORD_STATUSES].sort());
    expect(Object.keys(en.phases).sort()).toEqual([...SALESBUILDR_PHASES].sort());
    expect(Object.keys(en.orders.statuses).sort()).toEqual([...SALESBUILDR_INBOUND_STATUSES].sort());
    expect(Object.keys(en.orders.codes).sort()).toEqual([...SALESBUILDR_ORDER_CODES].sort());
    expect(Object.keys(en.orders.stepCodes).sort()).toEqual([...SALESBUILDR_STEP_CODES].sort());
    // Every opportunity code is either a note on the row or a text in the dialog.
    expect([...Object.keys(en.records.issues).filter((issue) => !['no_price', 'no_price_yet', 'no_category'].includes(issue)), ...Object.keys(en.conflict.codes)].sort())
      .toEqual([...SALESBUILDR_OPPORTUNITY_CODES].sort());
    const sync = ['sync', 'opportunitySync', 'opportunityReconcile'].map((name) => read(`ee/packages/salesbuildr/src/lib/${name}.ts`)).join('\n');
    for (const issue of Object.keys(en.records.issues)) expect(sync).toContain(`'${issue}'`);
    for (const issue of Object.keys(en.records.stockIssues)) expect(sync).toContain(`'${issue}'`);
  });

  it.each(locales)('has every key in %s', (locale) => {
    const keys = (value: any, prefix = ''): string[] => Object.entries(value)
      .flatMap(([key, entry]) => (typeof entry === 'object' ? keys(entry, `${prefix}${key}.`) : [`${prefix}${key}`]));
    // Languages differ in how many plural forms they have; validate-translations checks those.
    const texts = (of: string) => [...new Set(keys(integrations(of)).map((key) => key.replace(/_(one|few|many|other)$/, '')))].sort();
    expect(texts(locale)).toEqual(texts('en'));
    const settings = JSON.parse(read(`server/public/locales/${locale}/msp/settings.json`)).integrations;
    expect([settings.categories.salesQuoting.label, settings.items.salesbuildr.description, settings.loading.salesbuildr].every(Boolean)).toBe(true);
  });

  it('uses only keys that exist', () => {
    const en = integrations('en');
    const screens = 'ee/server/src/components/settings/integrations';
    const files = [`${screens}/SalesbuildrIntegrationSettings.tsx`, ...sources(`${screens}/salesbuildr`)];
    expect(files.length).toBeGreaterThan(6);
    for (const file of files) {
      for (const match of read(file).matchAll(/'integrations\.salesbuildr\.([\w.]+)'/g)) {
        expect(match[1].split('.').reduce((node: any, key) => node?.[key], en), match[1]).toEqual(expect.any(String));
      }
    }
  });
});
