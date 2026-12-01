import { describe, expect, it } from 'vitest';
import type { IBillingCharge, ScenarioDiscount } from '@alga-psa/types';
import { calculateContractBilling } from '@alga-psa/billing/lib/billing/domain';
import { applyScenarioDiscounts } from '../../lib/billing/simulator/applyScenarioDiscounts';
import { formatScheduleDiagnosticParams } from '../../components/billing/simulator/formatScheduleDiagnosticParams';

const charge = (line: string, amount: number, type = 'fixed', service = 'service') => ({
  type, serviceId: service, serviceName: service, client_contract_line_id: line,
  client_contract_id: 'cc', quantity: 1, rate: amount, total: amount,
  tax_amount: 0, is_taxable: false, servicePeriodStart: '2026-01-01', servicePeriodEnd: '2026-01-31',
}) as IBillingCharge;
const discount = (overrides: Partial<ScenarioDiscount> = {}): ScenarioDiscount => ({
  discount_id: 'discount', discount_name: 'Recurring discount', discount_type: 'percentage', value: 0.1,
  start_date: '2026-01-01T00:00:00Z', end_date: null, scope: 'line', contract_line_keys: ['a'], ...overrides,
});
function simulate(charges: IBillingCharge[], discounts: ScenarioDiscount[],
  invoiceWindow = { start: '2026-01-01', endExclusive: '2026-02-01' }) {
  const gross = calculateContractBilling({
    schemaVersion: 1, execution: { mode: 'simulate', tenantId: 'tenant', calculationId: 'test', asOf: '2026-01-15' },
    document: { clientId: 'client', currencyCode: 'USD', invoiceWindow },
    obligations: [], taxContexts: {}, supplementalCharges: charges,
  });
  return applyScenarioDiscounts(gross, discounts, 'tenant');
}

describe('simulated discounts use invoice settlement scope', () => {
  it('keeps a line percentage on its own line, including converted quote discounts', () => {
    const result = simulate([charge('a', 10000), charge('b', 90000)], [discount()]);
    expect(result.subtotal).toBe(99000);
    expect(result.discounts[0].amount).toBe(1000);
  });
  it('caps a contract fixed discount against the contract, not its attachment', () => {
    expect(simulate([charge('a', 10000), charge('b', 90000)], [discount({ scope: 'contract', discount_type: 'fixed', value: 20000 })]).subtotal).toBe(80000);
  });
  it('respects priority and remaining charge capacity', () => {
    expect(simulate([charge('a', 10000), charge('b', 90000)], [
      discount({ value: 1, priority: 2 }),
      discount({ discount_id: 'contract', scope: 'contract', priority: 1 }),
    ]).subtotal).toBe(81000);
  });
  it('settles one definition linked to several lines only once', () => {
    expect(simulate([charge('a', 10000), charge('b', 90000)], [discount({ scope: 'contract', contract_line_keys: ['a', 'b'] })]).subtotal).toBe(90000);
  });
  it('nets service discounts on products, while fixed parents remain serviceless', () => {
    expect(simulate([charge('a', 10000, 'product', 'product'), charge('b', 90000)], [discount({ scope: 'service', scope_service_id: 'product', contract_line_keys: [] })]).subtotal).toBe(99000);
    expect(simulate([charge('a', 10000)], [discount({ scope: 'service', scope_service_id: 'service' })]).subtotal).toBe(10000);
  });
  it('nets service discounts on recurring prepaid fees', () => {
    expect(simulate([charge('a', 10000, 'prepaid', 'block-service'), charge('b', 20000)], [
      discount({ scope: 'service', scope_service_id: 'block-service', contract_line_keys: [] }),
    ]).subtotal).toBe(29000);
  });
  it.each([null, 'invoice'] as const)('preserves %s scope when charge coverage differs from the invoice window', (scope) => {
    const laterCharge = { ...charge('b', 10000), servicePeriodStart: '2026-01-15', servicePeriodEnd: '2026-02-14' };
    expect(simulate([charge('a', 10000), laterCharge], [discount({ scope, end_date: '2026-01-10T00:00:00Z' })]).subtotal)
      .toBe(scope === null ? 18000 : 19000);
  });
  it('leaves item and unattached line scopes without a recurring discount base', () => {
    expect(simulate([charge('a', 10000)], [discount({ scope: 'item' }), discount({ discount_id: 'unattached', contract_line_keys: [] })]).subtotal).toBe(10000);
  });
  it('respects exclusive discount dates', () => {
    expect(simulate([charge('a', 10000)], [discount({ end_date: '2026-01-01T00:00:00Z' })]).subtotal).toBe(10000);
  });
  it.each([null, 'contract', 'line'] as const)('admits %s discounts on arrears service coverage', (scope) => {
    for (const end_date of ['2026-01-15', '2026-02-01']) {
      const result = simulate([charge('a', 50000)], [discount({ scope, end_date })],
        { start: '2026-02-01', endExclusive: '2026-03-01' });
      expect(result.subtotal).toBe(45000);
      expect(result.total).toBe(45000);
    }
  });
  it.each([
    { start_date: '2026-02-01', end_date: null },
    { start_date: '2025-12-01', end_date: '2026-01-01' },
  ])('excludes discounts outside arrears coverage: %j', (dates) => {
    expect(simulate([charge('a', 50000)], [discount(dates)],
      { start: '2026-02-01', endExclusive: '2026-03-01' }).subtotal).toBe(50000);
  });
  it('uses recurring detail coverage to admit an arrears discount', () => {
    const billed = { ...charge('a', 50000), servicePeriodStart: undefined, servicePeriodEnd: undefined,
      recurringDetailPeriods: [{ servicePeriodStart: '2026-01-01', servicePeriodEnd: '2026-01-31' }] } as IBillingCharge;
    expect(simulate([billed], [discount({ end_date: '2026-01-15' })],
      { start: '2026-02-01', endExclusive: '2026-03-01' }).subtotal).toBe(45000);
  });
  it('gives undated charges the represented service coverage, like invoice preview', () => {
    const undated = { ...charge('b', 50000), servicePeriodStart: undefined, servicePeriodEnd: undefined };
    const window = { start: '2026-02-01', endExclusive: '2026-03-01' };
    expect(simulate([charge('a', 50000), undated], [discount({ scope: 'contract', end_date: '2026-01-15' })], window).subtotal).toBe(90000);
    expect(simulate([charge('a', 50000), undated], [discount({ scope: null, start_date: '2026-02-01' })], window).subtotal).toBe(100000);
  });
  it.each(['percentage', 'fixed'] as const)('preserves the %s discount breakdown using the scoped base', (discount_type) => {
    const result = simulate([charge('a', 10000), charge('b', 90000)],
      [discount({ discount_type, value: discount_type === 'percentage' ? 0.1 : 1000 })]);
    const explanation = result.lines.find((line) => line.chargeFamily === 'discount')?.explanation;
    expect(explanation?.inputs).toEqual([{ label: 'Type', value: discount_type === 'percentage' ? '10%' : 'Fixed' }]);
    expect(explanation?.steps).toEqual([discount_type === 'percentage'
      ? '$100.00 × 10% = −$10.00' : 'Fixed discount = −$10.00']);
  });
});

describe('schedule diagnostic localization', () => {
  it.each(['de', 'fr'])('formats raw dates and money in %s', (locale) => {
    const params = formatScheduleDiagnosticParams({ rateCents: 123456, currencyCode: 'EUR', periodStart: '2026-03-01', periodEnd: '2026-04-01', line: 'Product' }, locale);
    expect(params.rate).toContain('1');
    expect(params.rate).toContain(',56');
    expect(params.period).not.toContain('Mar ');
    expect(params.period).toContain(locale === 'de' ? 'März' : 'mars');
  });
});
