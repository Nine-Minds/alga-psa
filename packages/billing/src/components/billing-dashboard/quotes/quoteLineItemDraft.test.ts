import { describe, expect, it } from 'vitest';
import {
  calculateDraftCadenceSummary,
  calculateDraftMonthlyRecurringNet,
  calculateDraftQuoteTotals,
  createCustomDraftQuoteItem,
  createDraftDiscountQuoteItem,
  createDraftQuoteItemFromQuoteItem,
  resolveDraftDiscountAmounts,
  type DraftQuoteItem,
} from './quoteLineItemDraft';

const asDraftItem = (item: DraftQuoteItem): DraftQuoteItem => item;

const serviceItem = (overrides: Partial<DraftQuoteItem> & { local_id: string }): DraftQuoteItem =>
  asDraftItem({
    service_id: `svc-${overrides.local_id}`,
    service_name: overrides.description ?? 'Service',
    description: overrides.description ?? 'Service',
    quantity: 1,
    unit_price: 0,
    is_optional: false,
    is_selected: true,
    is_recurring: false,
    billing_frequency: null,
    is_discount: false,
    discount_type: null,
    discount_percentage: null,
    applies_to_item_id: null,
    applies_to_service_id: null,
    is_taxable: true,
    tax_region: null,
    tax_rate: null,
    location_id: null,
    ...overrides,
  });

const customItem = (localId: string, unitPrice: number, overrides: Partial<DraftQuoteItem> = {}): DraftQuoteItem =>
  asDraftItem({
    ...createCustomDraftQuoteItem({ description: localId, unit_price: unitPrice, quantity: 1 }),
    local_id: localId,
    ...overrides,
  });

const fixedDiscount = (
  localId: string,
  amountMinor: number,
  overrides: Partial<DraftQuoteItem> = {}
): DraftQuoteItem =>
  asDraftItem({
    ...createDraftDiscountQuoteItem({
      description: `Discount ${localId}`,
      discount_type: 'fixed',
      fixed_amount: amountMinor,
    }),
    local_id: localId,
    ...overrides,
  });

describe('quoteLineItemDraft discount totals', () => {
  it('T004: baseline draft reproduces $50 monthly after two service-targeted $5 discounts', () => {
    const items = [
      serviceItem({ local_id: 'svc-a', description: 'Managed Support A', unit_price: 2500, is_recurring: true, billing_frequency: 'monthly' }),
      serviceItem({ local_id: 'svc-b', description: 'Managed Support B', unit_price: 3500, is_recurring: true, billing_frequency: 'monthly' }),
      fixedDiscount('disc-a', 500, { applies_to_service_id: 'svc-svc-a' }),
      fixedDiscount('disc-b', 500, { applies_to_service_id: 'svc-svc-b' }),
      customItem('onetime-0', 37353),
      customItem('onetime-1', 210863),
      customItem('onetime-2', 5581),
      customItem('onetime-3', 45000),
    ];

    const totals = calculateDraftQuoteTotals(items);

    expect(totals.subtotal).toBe(304797);
    expect(totals.discount_total).toBe(1000);
    expect(totals.tax).toBe(0);
    expect(totals.total_amount).toBe(303797);

    const amounts = resolveDraftDiscountAmounts(items);
    expect(amounts.get('disc-a')).toBe(500);
    expect(amounts.get('disc-b')).toBe(500);
  });

  it('T004: editing a discount target to a removed item resolves zero immediately', () => {
    const items = [
      serviceItem({ local_id: 'svc-a', description: 'Managed Support', unit_price: 2500, is_recurring: true, billing_frequency: 'monthly' }),
      fixedDiscount('disc-a', 500, { applies_to_item_id: 'svc-a' }),
    ];

    // The item is removed from the quote.
    const withoutTarget = items.filter((item) => item.local_id !== 'svc-a');
    const totals = calculateDraftQuoteTotals(withoutTarget);
    const amounts = resolveDraftDiscountAmounts(withoutTarget);

    expect(totals.discount_total).toBe(0);
    expect(amounts.get('disc-a')).toBe(0);
  });

  it('T004: optional unselected items contribute neither base nor allocation', () => {
    const items = [
      serviceItem({ local_id: 'svc-a', description: 'Managed Support', unit_price: 2500, is_recurring: true, billing_frequency: 'monthly' }),
      serviceItem({ local_id: 'svc-opt', description: 'Optional service', unit_price: 4000, is_recurring: true, billing_frequency: 'monthly', is_optional: true, is_selected: false }),
      fixedDiscount('disc-whole', 500),
    ];

    const totals = calculateDraftQuoteTotals(items);

    expect(totals.subtotal).toBe(2500);
    expect(totals.discount_total).toBe(500);
    expect(totals.total_amount).toBe(2000);
  });

  it('T004: editing price or quantity recomputes the derived discount total', () => {
    const base = (price: number) => [
      serviceItem({ local_id: 'svc-a', description: 'Managed Support', unit_price: price, is_recurring: true, billing_frequency: 'monthly' }),
      fixedDiscount('disc-a', 500, { applies_to_service_id: 'svc-svc-a' }),
    ];

    expect(calculateDraftQuoteTotals(base(2500)).total_amount).toBe(2500 - 500);
    // Raising the price above the discount keeps the full discount.
    expect(calculateDraftQuoteTotals(base(10000)).total_amount).toBe(10000 - 500);
    // Lowering the price below the discount caps the discount at the base.
    const capped = calculateDraftQuoteTotals(base(300));
    expect(capped.discount_total).toBe(300);
    expect(capped.total_amount).toBe(0);
  });

  it('T004: percentage discounts recompute from the eligible base on edit', () => {
    const items = [
      serviceItem({ local_id: 'svc-a', description: 'Managed Support', unit_price: 2500, is_recurring: true, billing_frequency: 'monthly' }),
      serviceItem({ local_id: 'svc-b', description: 'Managed Support B', unit_price: 3500, is_recurring: true, billing_frequency: 'monthly' }),
      {
        ...createDraftDiscountQuoteItem({
          description: '10% discount',
          discount_type: 'percentage',
          discount_percentage: 10,
        }),
        local_id: 'disc-pct',
        applies_to_service_id: 'svc-svc-a',
      } as DraftQuoteItem,
    ];

    const totals = calculateDraftQuoteTotals(items);
    expect(totals.discount_total).toBe(250); // 10% of the $25 service
    expect(totals.total_amount).toBe(6000 - 250);
  });
});

describe('quoteLineItemDraft monthly recurring net (sidebar)', () => {
  it('reduces the recurring-per-month figure by service-targeted discounts', () => {
    const items = [
      serviceItem({ local_id: 'svc-a', description: 'Managed Support A', unit_price: 2500, is_recurring: true, billing_frequency: 'monthly' }),
      serviceItem({ local_id: 'svc-b', description: 'Managed Support B', unit_price: 3500, is_recurring: true, billing_frequency: 'monthly' }),
      fixedDiscount('disc-a', 500, { applies_to_service_id: 'svc-svc-a' }),
      fixedDiscount('disc-b', 500, { applies_to_service_id: 'svc-svc-b' }),
    ];

    expect(calculateDraftMonthlyRecurringNet(items)).toBe(5000); // $60 - $10
  });

  it('allocates whole-quote discounts across mixed billing frequencies but only reduces the monthly rows', () => {
    const items = [
      serviceItem({ local_id: 'svc-m', description: 'Monthly service', unit_price: 3000, is_recurring: true, billing_frequency: 'monthly' }),
      serviceItem({ local_id: 'svc-q', description: 'Quarterly service', unit_price: 2000, is_recurring: true, billing_frequency: 'quarterly' }),
      fixedDiscount('disc-whole', 500),
    ];

    // 500 over a $50 recurring base splits 300 monthly / 200 quarterly. The
    // sidebar figure is monthly-only, so it reads $30 - $3 = $27 (2700).
    expect(calculateDraftMonthlyRecurringNet(items)).toBe(2700);
  });

  it('ignores optional unselected rows and treats required rows regardless of is_selected', () => {
    const items = [
      serviceItem({ local_id: 'svc-req', description: 'Required monthly', unit_price: 2500, is_recurring: true, billing_frequency: 'monthly', is_optional: false, is_selected: false }),
      serviceItem({ local_id: 'svc-opt', description: 'Optional monthly', unit_price: 4000, is_recurring: true, billing_frequency: 'monthly', is_optional: true, is_selected: false }),
      fixedDiscount('disc-req', 500, { applies_to_service_id: 'svc-svc-req' }),
    ];

    expect(calculateDraftMonthlyRecurringNet(items)).toBe(2000); // $25 - $5; optional excluded
  });

  it('excludes optional items from the required net regardless of selection', () => {
    const items = [
      serviceItem({ local_id: 'svc-a', description: 'Managed Support', unit_price: 2500, is_recurring: true, billing_frequency: 'monthly' }),
      serviceItem({
        local_id: 'svc-b',
        description: 'Optional defaulted',
        unit_price: 1500,
        is_recurring: true,
        billing_frequency: 'monthly',
        is_optional: true,
        is_selected: null as unknown as boolean,
      }),
    ];

    expect(calculateDraftMonthlyRecurringNet(items)).toBe(2500);
  });
});

describe('quoteLineItemDraft cadence summary (editor == PDF)', () => {
  // Same one-time + monthly + annual + optional fixture the adapter suite uses,
  // so the draft's per-cadence nets and if-selected figures must match the
  // rendered PDF bands exactly.
  const mixedCadenceItems = (): DraftQuoteItem[] => [
    serviceItem({ local_id: 'monthly-req', description: 'Managed Support', unit_price: 10000, is_recurring: true, billing_frequency: 'monthly' }),
    serviceItem({ local_id: 'annual-req', description: 'Annual Firewall Subscription', unit_price: 15900, is_recurring: true, billing_frequency: 'annually' }),
    serviceItem({ local_id: 'onetime-req', description: 'Onboarding', unit_price: 25000, is_recurring: false }),
    serviceItem({ local_id: 'monthly-opt', description: 'Optional Endpoint Backup', unit_price: 4000, is_recurring: true, billing_frequency: 'monthly', is_optional: true, is_selected: true }),
    serviceItem({ local_id: 'annual-opt', description: 'Optional Annual Security Review', unit_price: 5000, is_recurring: true, billing_frequency: 'annually', is_optional: true, is_selected: false }),
    fixedDiscount('disc-annual', 1000, { applies_to_item_id: 'annual-req' }),
  ];

  it('draft totals count required + selected optional rows and report pending add-ons as optional_*', () => {
    const totals = calculateDraftQuoteTotals(mixedCadenceItems());

    expect(totals.subtotal).toBe(54900); // required $509 + selected optional $40
    expect(totals.discount_total).toBe(1000);
    expect(totals.tax).toBe(0);
    expect(totals.total_amount).toBe(53900);
    expect(totals.optional_subtotal).toBe(5000); // pending annual add-on only
    expect(totals.optional_tax).toBe(0);
    expect(totals.optional_total).toBe(5000);
  });

  it('per-cadence nets and optional totals match the adapter bands on the same fixture', () => {
    const summary = calculateDraftCadenceSummary(mixedCadenceItems());
    const byKey = Object.fromEntries(summary.map((entry) => [entry.cadence_key, entry]));

    expect(summary.map((entry) => entry.cadence_key)).toEqual(['monthly', 'annually', 'onetime']);

    // Included nets equal the adapter's per-band `subtotal` (the selected
    // monthly add-on counts); the discount lands on the annual band only.
    expect(byKey.monthly?.net).toBe(14000);
    expect(byKey.annually?.net).toBe(14900);
    expect(byKey.onetime?.net).toBe(25000);

    // Pending figures equal the adapter's per-band `optional_subtotal`.
    expect(byKey.monthly?.optional_total).toBe(0);
    expect(byKey.annually?.optional_total).toBe(5000);
    expect(byKey.onetime?.optional_total).toBe(0);
  });
});

describe('quoteLineItemDraft optional if-selected tax (alga-2026-0002383 SMOKE-2383-TAX)', () => {
  // Same fixture as the adapter suite: required $759 at 6% plus optional
  // monthly $40 (selected) and annual $50 toggled either way. Draft rows carry
  // the persisted tax_rate, so the editor derives the same totals the server
  // persists ($846.94 / $899.94) and quotes the pending add-on at $53.00.
  const taxItems = (annualSelected: boolean): DraftQuoteItem[] => [
    serviceItem({ local_id: 'monthly-req', description: 'Managed Support', unit_price: 10000, is_recurring: true, billing_frequency: 'monthly', tax_rate: 6 }),
    serviceItem({ local_id: 'annual-req', description: 'Annual Firewall Subscription', unit_price: 15900, is_recurring: true, billing_frequency: 'annually', tax_rate: 6 }),
    serviceItem({ local_id: 'onetime-req', description: 'Onboarding', unit_price: 50000, is_recurring: false, tax_rate: 6 }),
    serviceItem({ local_id: 'monthly-opt', description: 'Optional Endpoint Backup', unit_price: 4000, is_recurring: true, billing_frequency: 'monthly', is_optional: true, is_selected: true, tax_rate: 6 }),
    serviceItem({ local_id: 'annual-opt', description: 'Optional Annual Security Review', unit_price: 5000, is_recurring: true, billing_frequency: 'annually', is_optional: true, is_selected: annualSelected, tax_rate: 6 }),
  ];

  it.each([
    ['unselected', false],
    ['selected', true],
  ])('presents the persisted total with the annual add-on %s and quotes the pending add-on at $53.00', (_label, annualSelected) => {
    const totals = calculateDraftQuoteTotals(taxItems(annualSelected));

    expect(totals.subtotal).toBe(annualSelected ? 84900 : 79900);
    expect(totals.tax).toBe(annualSelected ? 5094 : 4794);
    expect(totals.total_amount).toBe(annualSelected ? 89994 : 84694);
    expect(totals.optional_subtotal).toBe(annualSelected ? 0 : 5000);
    expect(totals.optional_tax).toBe(annualSelected ? 0 : 300);
    expect(totals.optional_total).toBe(annualSelected ? 0 : 5300);
  });

  it('honours is_taxable=false on a pending optional row', () => {
    const items = taxItems(false);
    items.find((item) => item.local_id === 'annual-opt')!.is_taxable = false;

    const totals = calculateDraftQuoteTotals(items);
    expect(totals.optional_tax).toBe(0);
    expect(totals.optional_total).toBe(5000);
  });
});

describe('drafts of lines with unreadable values', () => {
  const line = { quote_item_id: 'a', description: 'Line', quantity: 2, is_optional: false, is_recurring: true, billing_frequency: 'monthly' };

  it('tells a hidden value from an empty one and from 0', () => {
    const hidden = createDraftQuoteItemFromQuoteItem(line as any);
    expect(hidden).toMatchObject({ price_hidden: true, cost_hidden: true });
    expect(hidden).not.toHaveProperty('unit_price');
    expect(hidden).not.toHaveProperty('cost');

    const visible = createDraftQuoteItemFromQuoteItem({ ...line, unit_price: 0, cost: null, cost_currency: null } as any);
    expect(visible).toMatchObject({ unit_price: 0, cost: null });
    expect(visible).not.toHaveProperty('price_hidden');
    expect(visible).not.toHaveProperty('cost_hidden');
  });

  it('reports every figure that rests on a hidden price as unknown', () => {
    const items = [createDraftQuoteItemFromQuoteItem(line as any)];
    expect(calculateDraftQuoteTotals(items)).toMatchObject({ subtotal: null, total_amount: null, discount_total: 0, optional_total: 0 });
    expect(calculateDraftCadenceSummary(items)).toEqual([expect.objectContaining({ net: null })]);
    expect(calculateDraftMonthlyRecurringNet(items)).toBeNull();

    const discounted = [...items, createDraftDiscountQuoteItem({ description: 'D', discount_type: 'percentage', discount_percentage: 10 })];
    expect(calculateDraftQuoteTotals(discounted).discount_total).toBeNull();
    expect(Array.from(resolveDraftDiscountAmounts(discounted).values())).toEqual([null]);

    // A fixed amount is shared by size, so a visible line beside a hidden one has no known net either.
    const visible = { ...createCustomDraftQuoteItem({ description: 'V', unit_price: 1000 }), is_recurring: false };
    const shared = [...items, visible, createDraftDiscountQuoteItem({ description: 'F', discount_type: 'fixed', fixed_amount: 100 })];
    expect(calculateDraftCadenceSummary(shared).map((entry) => entry.net)).toEqual([null, null]);
  });
});
