import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const source = (file: string) => readFileSync(resolve(__dirname, '../../../../../', file), 'utf8');

// Guard the separate entry points alongside the behavior tests of the shared
// validator, resolver, draft transitions and REST schemas.
it('checks new assignments at the shared client insert, including clones and CSV', () => {
  const creation = source('shared/models/clientCreation.ts');
  expect(creation.indexOf('await assertPaymentTermAssignment')).toBeGreaterThan(0);
  expect(creation.indexOf('await assertPaymentTermAssignment')).toBeLessThan(creation.indexOf('.insert('));
  for (const [file, inserts] of [
    ['packages/clients/src/actions/clientActions.ts', 1],
    ['packages/clients/src/lib/recordsImport/clientRowImporter.ts', 1],
    ['shared/models/clientModel.ts', 1],
    ['shared/workflow/runtime/actions/businessOperations/clients.ts', 2],
    ['server/src/lib/api/services/ClientService.ts', 1],
  ] as const) {
    const code = source(file);
    expect(code.match(/createClientWithDefaults\(/g), file).toHaveLength(inserts);
    expect(code, file).toContain('await assertPaymentTermAssignment(');
  }
  expect(source('packages/clients/src/lib/recordsImport/clientRowImporter.ts')).toContain('await assertPaymentTermAssignment(trx, tenant, termId)');
  expect(source('shared/workflow/runtime/actions/businessOperations/clients.ts')).toContain('payment_terms: source.payment_terms');
});

it.each([
  'packages/billing/src/actions/invoiceGeneration.ts',
  'packages/billing/src/actions/manualInvoiceActions.ts',
  'packages/billing/src/services/hourBlockPurchaseInvoice.ts',
  'packages/billing/src/actions/salesOrderInvoicingActions.ts',
  'packages/billing/src/actions/creditActions.ts',
  'packages/billing/src/services/prepaidBlockFollowOnInvoice.ts',
  'packages/billing/src/services/quoteConversionService.ts',
  'shared/workflow/runtime/actions/businessOperations/crmWorkerDal.ts',
  'server/src/lib/api/services/InvoiceService.ts',
  'server/src/lib/api/services/FinancialService.ts',
])('stores resolved terms on %s', file => {
  expect(source(file)).toContain('invoiceTermSnapshot(');
});

it('routes bucket auto-replenishment through createHourBlockPurchaseInvoiceInternal with tenant-local due-on-receipt override', () => {
  const code = source('packages/billing/src/lib/prepaidAutoReplenishment.ts');
  expect(code).toContain('resolveTenantToday(');
  expect(code).toContain('createHourBlockPurchaseInvoiceInternal(');
  expect(code).toMatch(/\binvoiceDate\b/);
  expect(code).toMatch(/\bdueDate\s*:\s*invoiceDate\b/);
});

it.each([
  ['ee/server/src/lib/extensions/invoicingHostApi.ts', 'input.dueDate ?? invoiceDate'],
])('keeps due-on-issue behavior without a term in %s', (file, expression) => {
  const code = source(file);
  expect(code).toContain(expression);
  expect(code).not.toContain('invoiceTermSnapshot(');
});

it('keeps the unguarded term catalog action out of billingAndTax', () => {
  expect(source('packages/billing/src/actions/billingAndTax.ts')).not.toContain('getPaymentTermsList');
});
