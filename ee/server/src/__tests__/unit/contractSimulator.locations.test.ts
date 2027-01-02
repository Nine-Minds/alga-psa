/**
 * The simulator's invoice preview must fill `groupsByLocation` the way issued
 * invoices do, or a by-location layout cannot render it at all.
 */
import { describe, expect, it, vi } from 'vitest';
import type { WasmInvoiceLineItemLocation, WasmInvoiceViewModel } from '@alga-psa/types';

const locationRows = vi.hoisted(() => [
  { id: 'loc-north', location_name: 'North Office', address_line1: '1 North St', city: 'Albany', state_province: 'NY', postal_code: '12207', country_code: 'US', country_name: 'United States' },
  { id: 'loc-south', location_name: 'South Office', address_line1: '2 South St', city: 'Yonkers', state_province: 'NY', postal_code: '10701', country_code: 'US', country_name: 'United States' },
]);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/db')),
  tenantDb: () => ({
    table: () => ({
      select: () => ({
        whereIn: async (_column: string, ids: string[]) =>
          locationRows.filter((row) => ids.includes(row.id)),
      }),
    }),
  }),
}));

import { evaluateTemplateAst } from '@alga-psa/billing/lib/invoice-template-ast/evaluator';
import {
  getStandardTemplateAstByCode,
  STANDARD_INVOICE_BY_LOCATION_CODE,
} from '@alga-psa/billing/lib/invoice-template-ast/standardTemplates';
import {
  enrichInvoiceViewModelWithLocations,
  loadInvoiceLocations,
} from '@alga-psa/billing/lib/adapters/invoiceAdapters.server';
import { applyScenarioDiscounts } from '@ee/lib/billing/simulator/applyScenarioDiscounts';
import { buildSimulatedPeriod } from '@ee/lib/billing/simulator/loadSimulationCalculationInput';
import { ScenarioChargeSource } from '@ee/lib/billing/simulator/scenarioChargeSource';

const window = { index: 0, startDate: '2026-10-01', endDateExclusive: '2026-11-01' };

function calculationFor(lines: Array<{ name: string; net: number; tax: number; locationId: string | null }>) {
  const subtotal = lines.reduce((sum, line) => sum + line.net, 0);
  const taxTotal = lines.reduce((sum, line) => sum + line.tax, 0);
  return {
    currencyCode: 'USD',
    invoiceWindow: { start: window.startDate, endExclusive: window.endDateExclusive },
    lines: lines.map((line) => ({
      lineKey: line.name,
      obligationId: line.name,
      contractLineId: line.name,
      chargeFamily: 'fixed',
      serviceId: line.name,
      description: line.name,
      quantity: 1,
      unitRate: line.net,
      netAmount: line.net,
      taxAmount: line.tax,
      grossAmount: line.net + line.tax,
      explanation: null,
    })),
    sourceCharges: lines.map((line) => ({
      type: 'fixed',
      serviceId: line.name,
      serviceName: line.name,
      total: line.net,
      client_contract_line_id: line.name,
      location_id: line.locationId,
    })),
    subtotal,
    taxTotal,
    total: subtotal + taxTotal,
  } as any;
}

async function simulate(
  calculation: any,
): Promise<WasmInvoiceViewModel> {
  const locationsById: Map<string, WasmInvoiceLineItemLocation> = await loadInvoiceLocations(
    {} as any,
    'tenant',
    calculation.sourceCharges.map((charge: any) => charge.location_id),
  );
  return buildSimulatedPeriod(
    { window, obligations: [], taxContexts: {} },
    { scenario_id: 's', currency_code: 'USD', lines: [], invoice_schedule: { billing_cycle: 'monthly' } } as any,
    null,
    { customer: { name: 'Client', address: '' }, tenantClient: null },
    calculation,
    locationsById,
  ).invoice_view_model;
}

const summary = (viewModel: WasmInvoiceViewModel) =>
  viewModel.groupsByLocation?.map((group) => ({
    location_id: group.location_id,
    name: group.name,
    items: group.items.map((item) => item.description),
    subtotal: group.subtotal,
    tax: group.tax,
    total: group.total,
  }));

const twoSitesAndUnassigned = [
  { name: 'North support', net: 10_000, tax: 800, locationId: 'loc-north' },
  { name: 'Company-wide licence', net: 500, tax: 0, locationId: null },
  { name: 'South support', net: 20_000, tax: 1_600, locationId: 'loc-south' },
  { name: 'North backup', net: 3_000, tax: 240, locationId: 'loc-north' },
];

describe('simulated invoice location groups', () => {
  it('groups two locations and an unassigned line in first-seen order with subtotals', async () => {
    const viewModel = await simulate(calculationFor(twoSitesAndUnassigned));

    expect(summary(viewModel)).toEqual([
      { location_id: 'loc-north', name: 'North Office', items: ['North support', 'North backup'], subtotal: 13_000, tax: 1_040, total: 14_040 },
      { location_id: null, name: null, items: ['Company-wide licence'], subtotal: 500, tax: 0, total: 500 },
      { location_id: 'loc-south', name: 'South Office', items: ['South support'], subtotal: 20_000, tax: 1_600, total: 21_600 },
    ]);
    expect(viewModel.hasMultipleLocations).toBe(true);
    expect(viewModel.items[0].location?.full_address).toContain('1 North St');
    // Line order is the invoice's, not the groups'.
    expect(viewModel.items.map((item) => item.description)).toEqual(
      twoSitesAndUnassigned.map((line) => line.name),
    );
  });

  it('gives the same items, groups and flag as the issued-invoice enrichment', async () => {
    const simulated = await simulate(calculationFor(twoSitesAndUnassigned));
    const issued = await enrichInvoiceViewModelWithLocations({} as any, 'tenant', {
      items: simulated.items.map(({ location: _location, ...item }) => item),
    } as any);

    expect(simulated.items).toEqual(issued.items);
    expect(simulated.groupsByLocation).toEqual(issued.groupsByLocation);
    expect(simulated.hasMultipleLocations).toBe(issued.hasMultipleLocations);
  });

  it('puts an invoice with no locations in one unassigned group, and an empty invoice in none', async () => {
    const viewModel = await simulate(
      calculationFor([{ name: 'Support', net: 100, tax: 0, locationId: null }]),
    );
    expect(summary(viewModel)).toEqual([
      { location_id: null, name: null, items: ['Support'], subtotal: 100, tax: 0, total: 100 },
    ]);
    expect(viewModel.hasMultipleLocations).toBe(false);
    expect(viewModel.items[0]).toMatchObject({ location_id: null, location: null });

    const empty = await simulate(calculationFor([]));
    expect(empty.groupsByLocation).toEqual([]);
    expect(empty.hasMultipleLocations).toBe(false);
  });

  it('leaves a discount line unassigned', async () => {
    const calculation = applyScenarioDiscounts(
      calculationFor([{ name: 'North support', net: 10_000, tax: 0, locationId: 'loc-north' }]),
      [{ discount_id: 'd', discount_name: 'Loyalty', discount_type: 'percentage', value: 0.1, start_date: '2026-01-01', end_date: null, contract_line_keys: [] } as any],
      'tenant',
    );
    const viewModel = await simulate(calculation);

    expect(summary(viewModel)).toEqual([
      expect.objectContaining({ location_id: 'loc-north', subtotal: 10_000 }),
      expect.objectContaining({ location_id: null, items: ['Loyalty'], subtotal: -1_000 }),
    ]);
  });

  it('lets the standard by-location layout evaluate', async () => {
    const viewModel = await simulate(calculationFor(twoSitesAndUnassigned));
    const ast = getStandardTemplateAstByCode(STANDARD_INVOICE_BY_LOCATION_CODE)!;

    const evaluation = evaluateTemplateAst(ast, viewModel as any);

    expect(evaluation.bindings.groupsByLocation).toHaveLength(3);
  });

  it('gives an up-front prepaid block fee its line location, as the engine does', async () => {
    const source = new ScenarioChargeSource({
      scenario: { contract_id: 'c', name: 'Contract' },
      line: { key: 'line', services: [] },
      lineFacts: { tenantId: 'tenant', locationId: 'loc-north' },
      billingPeriod: { startDate: window.startDate, endDate: window.endDateExclusive },
      currencyCode: 'USD',
      periodIndex: 0,
      run: {
        prepaidLedgers: new Map([
          ['line', {
            config: { block_minutes: 600, block_price: 100_000 },
            soldAs: { service_id: 'svc', service_name: 'Block' },
            pricing: {
              contractLineId: 'line',
              blockMinutes: 600,
              storedPrice: 100_000,
              provenance: 'custom',
              soldAsServiceId: 'svc',
              catalogPrices: [],
              schedules: [],
            },
            issuesByPeriod: new Map([[0, [{ blockOrdinal: 1, issueDate: window.startDate }]]]),
          }],
        ]),
      },
    } as any);

    await expect(source.prepaidBlockIssuances()).resolves.toEqual([
      expect.objectContaining({ locationId: 'loc-north' }),
    ]);
  });
});
