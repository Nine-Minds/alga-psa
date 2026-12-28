// Run after building the shared package and its workspace dependencies.
import assert from 'node:assert/strict';
import test from 'node:test';

const exportsByEntry = {
  billingProfileOwnership: ['BillingProfileOwnershipError', 'assertOwnedActiveBillingProfile', 'prepareBillingProfilePatch'],
  billingClientAuthorization: ['requireBillingClient', 'scopedBillingClientQuery'],
  clientBillingMutations: [
    'canCreateNextBillingCycle', 'createAuthorizedNextBillingCycle',
    'nextBillingCycleStatus', 'updateAuthorizedClientBillingSchedule',
  ],
  invoiceTemplates: ['getInvoiceTemplates', 'getDefaultInvoiceTemplate', 'setClientTemplate'],
  taxSettings: [
    'createDefaultTaxSettings', 'updateClientTaxExemptStatus', 'updateClientTaxSettings',
    'getClientTaxSettings', 'getClientTaxExemptStatus', 'getEffectiveTaxSourceForClient',
    'canClientOverrideTaxSource',
  ],
  taxCapAmount: ['normalizeTaxCapAmount'],
  taxRates: ['addTaxRate', 'getActiveTaxRegions', 'getTaxRates', 'validateTaxRateDateRange'],
};

for (const [entry, names] of Object.entries(exportsByEntry)) {
  test(`native Node ESM loads the built shared ${entry} subpath`, async () => {
    const specifier = `@alga-psa/shared/billingClients/${entry}`;
    assert.ok(import.meta.resolve(specifier).endsWith(`/dist/billingClients/${entry}.js`));
    const built = await import(specifier);
    for (const name of names) {
      assert.equal(typeof built[name], 'function', `${entry}.${name}`);
    }
  });
}
