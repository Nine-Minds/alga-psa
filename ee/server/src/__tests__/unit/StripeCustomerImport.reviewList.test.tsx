// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import StripeCustomerImport from '@ee/components/settings/billing/StripeCustomerImport';
import type { AlgaState, MatchOutcome, RowPlan, RowTarget, StripeCustomerSnapshot } from '@ee/lib/payments/stripeImportClassifier';
import type { BillingEmailGaps, ImportRowResult } from '@ee/lib/payments/StripeCustomerImportService';
import { fillFromFile, importOutcome, indexBillingEmailGaps, initialOrder, missingBillingEmail } from '@ee/components/settings/billing/stripeImportReviewModel';

const mocks = vi.hoisted(() => ({
  getStripeImportReviewAction: vi.fn(),
  readStripeImportCustomersAction: vi.fn(),
  executeStripeImportAction: vi.fn(),
}));

vi.mock('@ee/lib/actions/stripe-import-actions', () => mocks);

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));

// Radix selects and the searching client picker are stood in for by native selects.
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange, disabled }: any) => (
    <select id={id} value={value ?? ''} disabled={disabled} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">-</option>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, selectedClientId, knownClients, onSelect, disabled }: any) => (
    <select id={id} value={selectedClientId ?? ''} disabled={disabled} onChange={(e) => onSelect(e.target.value || null)}>
      <option value="">-</option>
      {knownClients.map((client: any) => <option key={client.client_id} value={client.client_id}>{client.client_name}</option>)}
    </select>
  ),
}));

const ALGA: AlgaState = {
  tenantId: 'tenant-1', accountId: 'acct_tenant', now: new Date('2026-10-20T00:00:00Z'), supportedCurrencies: ['USD'], newClientCurrency: 'usd',
  clients: [
    { clientId: 'client-acme', clientName: 'Acme', isInactive: false, currency: 'usd' },
    { clientId: 'client-globex', clientName: 'Globex', isInactive: false, currency: 'usd' },
  ],
  profiles: [
    { clientId: 'client-acme', billingProfileId: 'prof-hq', clientName: 'Acme', profileName: 'Headquarters', isActive: true, isDefault: true, currency: 'usd' },
    { clientId: 'client-acme', billingProfileId: 'prof-east', clientName: 'Acme', profileName: 'East', isActive: true, currency: 'usd' },
    { clientId: 'client-globex', billingProfileId: 'prof-globex', clientName: 'Globex', profileName: 'Main', isActive: true, isDefault: true, currency: 'usd' },
  ],
  mappings: [], paymentMethods: [], enrolledProfileIds: [], pendingImports: [],
  permissions: { createClient: true, createProfile: true },
};

const customer = (id: string, name: string): StripeCustomerSnapshot => ({
  id, name, email: `${id}@x.test`, currency: null, defaultPaymentMethodId: null, metadata: {}, paymentMethods: [],
});

const acmeCandidates: MatchOutcome = {
  kind: 'candidates', matchedBy: 'name', reason: 'multiple-profiles',
  candidates: [{ clientId: 'client-acme', billingProfileId: 'prof-hq' }, { clientId: 'client-acme', billingProfileId: 'prof-east' }],
};

const NO_GAPS: BillingEmailGaps = { billingProfileIds: [], clientIds: [] };
const WARNING = 'No billing email found. Payment links will fail until you add one.';
const warned = (id: string) => status(id)!.includes(WARNING);

function serve(customers: StripeCustomerSnapshot[], matches: Record<string, MatchOutcome>, billingEmailGaps: BillingEmailGaps = NO_GAPS) {
  mocks.getStripeImportReviewAction.mockResolvedValue({ success: true, data: { customers, matches, truncated: false, alga: ALGA, billingEmailGaps } });
  mocks.readStripeImportCustomersAction.mockImplementation(async ({ customerIds }: { customerIds: string[] }) => ({
    success: true,
    data: { customers: customerIds.map((id) => ({ customerId: id, snapshot: customers.find((c) => c.id === id) ?? null })) },
  }));
}

let container: HTMLElement;
const el = <T extends HTMLElement = HTMLInputElement>(id: string) => container.querySelector<T>(`#${id}`)!;
const set = (id: string, value: string) => fireEvent.change(el(id), { target: { value } });
const status = (id: string) => el(`stripe-import-status-${id}`).textContent;
const button = (id: string) => el<HTMLButtonElement>(id);
const serverCalls = () => [mocks.getStripeImportReviewAction, mocks.readStripeImportCustomersAction, mocks.executeStripeImportAction]
  .map((mock) => mock.mock.calls.length);

async function open() {
  ({ container } = render(<StripeCustomerImport />));
  fireEvent.click(button('stripe-import-open'));
  await waitFor(() => expect(el('stripe-import-table')).not.toBeNull());
  await waitFor(() => expect(mocks.readStripeImportCustomersAction).toHaveBeenCalled());
  await waitFor(() => expect(el('stripe-import-progress')).toBeNull());
}

describe('StripeCustomerImport review list', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('changes a choice and drops the only row without calling the server or disabling anything', async () => {
    serve([customer('cus_one', 'Solo')], { cus_one: { kind: 'match', matchedBy: 'name', clientId: 'client-globex', billingProfileId: 'prof-globex' } });
    await open();
    expect(status('cus_one')).toContain('Ready');
    const calls = serverCalls();
    const enabled = () => [...container.querySelectorAll('select, input, button')].filter((node) => (node as HTMLButtonElement).disabled).map((node) => node.id);

    set('stripe-import-mode-cus_one', 'skip');
    expect(status('cus_one')).toContain('Not importing');
    expect(screen.getByText('Solo')).toBeTruthy();
    expect(screen.getByText('cus_one@x.test')).toBeTruthy();
    expect(container.querySelector('#stripe-import-table .opacity-60')).toBeNull();
    // Only Import is off, and it says why.
    expect(enabled()).toContain('stripe-import-execute');
    expect(enabled().filter((id) => /mode|client|profile|reset/.test(id))).toEqual([]);
    expect(el('stripe-import-execute-note').textContent).toContain('nothing to import');

    set('stripe-import-mode-cus_one', 'link');
    set('stripe-import-client-cus_one', 'client-globex');
    expect(status('cus_one')).toContain('Ready');
    set('stripe-import-client-cus_one', 'client-acme');
    expect(status('cus_one')).toContain('Needs a choice');
    set('stripe-import-profile-cus_one', 'prof-east');
    expect(status('cus_one')).toContain('Ready');
    expect(serverCalls()).toEqual(calls);
  });

  it('assigns three customers of one client to three profiles, one new, and submits those targets', async () => {
    serve([customer('cus_a', 'Acme'), customer('cus_b', 'Acme'), customer('cus_c', 'Acme')],
      { cus_a: acmeCandidates, cus_b: acmeCandidates, cus_c: acmeCandidates });
    mocks.executeStripeImportAction.mockResolvedValue({ success: true, data: { results: [], alga: ALGA } });
    await open();
    for (const id of ['cus_a', 'cus_b', 'cus_c']) expect(status(id)).toContain('Needs a choice');

    set('stripe-import-profile-cus_a', 'prof-hq');
    set('stripe-import-profile-cus_b', 'prof-hq');
    // Both rows are blocked at once and each names the other.
    expect(status('cus_a')).toContain("Can't import");
    expect(status('cus_a')).toContain('Also on: Acme');
    expect(status('cus_b')).toContain("Can't import");

    set('stripe-import-profile-cus_b', 'prof-east');
    set('stripe-import-profile-cus_c', '__new__');
    set('stripe-import-profile-name-cus_c', 'east');
    expect(status('cus_c')).toContain('profile-name-taken');
    set('stripe-import-profile-name-cus_c', 'Warehouse');
    for (const id of ['cus_a', 'cus_b', 'cus_c']) expect(status(id)).toContain('Ready');

    // People see names, never client or profile ids.
    expect(container.textContent).not.toMatch(/client-acme|prof-hq|prof-east/);

    fireEvent.click(button('stripe-import-execute'));
    await waitFor(() => expect(mocks.executeStripeImportAction).toHaveBeenCalledTimes(1));
    expect(mocks.executeStripeImportAction.mock.calls[0][0].rows.map((row: any) => [row.customerId, row.target])).toEqual([
      ['cus_a', { kind: 'profile', clientId: 'client-acme', billingProfileId: 'prof-hq' }],
      ['cus_b', { kind: 'profile', clientId: 'client-acme', billingProfileId: 'prof-east' }],
      ['cus_c', { kind: 'new-profile', clientId: 'client-acme', profileName: 'Warehouse' }],
    ]);
  });

  it('shows progress, then Retry on the one failed row while the others stay editable and importable', async () => {
    const customers = [customer('cus_ok', 'Globex'), customer('cus_bad', 'Broken')];
    serve(customers, {
      cus_ok: { kind: 'match', matchedBy: 'name', clientId: 'client-globex', billingProfileId: 'prof-globex' },
      cus_bad: { kind: 'match', matchedBy: 'email', clientId: 'client-acme', billingProfileId: 'prof-hq' },
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let fail = true;
    mocks.readStripeImportCustomersAction.mockImplementation(async ({ customerIds }: { customerIds: string[] }) => {
      await gate;
      return { success: true, data: { customers: customerIds.map((id) => (id === 'cus_bad' && fail
        ? { customerId: id, snapshot: null, error: 'Stripe timed out' }
        : { customerId: id, snapshot: customers.find((c) => c.id === id) })) } };
    });

    ({ container } = render(<StripeCustomerImport />));
    fireEvent.click(button('stripe-import-open'));
    await waitFor(() => expect(el('stripe-import-progress')?.textContent).toContain('0'));
    expect(el('stripe-import-mode-cus_ok').disabled).toBe(false);
    expect(button('stripe-import-execute').disabled).toBe(true);
    expect(el('stripe-import-execute-note').textContent).toContain('still being read');

    release();
    await waitFor(() => expect(el('stripe-import-retry-cus_bad')).not.toBeNull());
    expect(el('stripe-import-table').textContent).toContain('Stripe timed out');
    expect(el('stripe-import-retry-cus_ok')).toBeNull();
    expect(el('stripe-import-mode-cus_ok').disabled).toBe(false);
    expect(el('stripe-import-mode-cus_bad').disabled).toBe(false);
    expect(status('cus_ok')).toContain('Ready');
    expect(button('stripe-import-execute').disabled).toBe(false);

    fail = false;
    fireEvent.click(button('stripe-import-retry-cus_bad'));
    await waitFor(() => expect(status('cus_bad')).toContain('Ready'));
    expect(mocks.readStripeImportCustomersAction.mock.calls.at(-1)![0]).toEqual({ customerIds: ['cus_bad'] });
  });

  it('fills choices from a pasted file and keeps an unresolved line correctable with its text', async () => {
    serve([customer('cus_good', 'First'), customer('cus_typo', 'Second')], { cus_good: { kind: 'none' }, cus_typo: { kind: 'none' } });
    await open();

    fireEvent.change(el('stripe-import-csv'), { target: { value: 'client,billing_profile,customer_id\nAcme,East,cus_good\nGlobx,Main,cus_typo' } });
    fireEvent.click(button('stripe-import-fill'));

    expect(el('stripe-import-profile-cus_good').value).toBe('prof-east');
    expect(status('cus_good')).toContain('Ready');
    expect(status('cus_typo')).toContain('Needs a choice');
    expect(el('stripe-import-table').textContent).toContain('From your file: Globx,Main,cus_typo');
    expect(el('stripe-import-table').textContent).not.toContain('From your file: Acme,East');

    set('stripe-import-mode-cus_typo', 'link');
    set('stripe-import-client-cus_typo', 'client-globex');
    expect(status('cus_typo')).toContain('Ready');
    // Filling is local; customers already listed are not read again.
    expect(mocks.readStripeImportCustomersAction).toHaveBeenCalledTimes(1);
  });

  it('offers to link when a new client name exists, and filters by status without losing the edited row', async () => {
    serve([customer('cus_new', 'Initrode'), customer('cus_two', 'Globex')],
      { cus_new: { kind: 'none' }, cus_two: { kind: 'match', matchedBy: 'name', clientId: 'client-globex', billingProfileId: 'prof-globex' } });
    await open();

    fireEvent.click(button('stripe-import-filter-needs-choice'));
    const table = within(el('stripe-import-table'));
    expect(table.queryByText('cus_two')).toBeNull();
    set('stripe-import-mode-cus_new', 'create');
    expect(el('stripe-import-client-name-cus_new').value).toBe('Initrode');
    expect(el('stripe-import-client-email-cus_new').value).toBe('cus_new@x.test');
    // The row became Ready and stays where the reviewer is working on it.
    expect(status('cus_new')).toContain('Ready');

    set('stripe-import-client-name-cus_new', 'Acme');
    expect(status('cus_new')).toContain('client-name-taken');
    fireEvent.click(button('stripe-import-link-existing-cus_new'));
    expect(el('stripe-import-client-cus_new').value).toBe('client-acme');
  });

  it('leaves linked customers alone unless updated or enrolled, and reports each row after import', async () => {
    const withCard: StripeCustomerSnapshot = { ...customer('cus_linked', 'Globex'), metadata: { tenant_id: 'tenant-1', client_id: 'client-globex', billing_profile_id: 'prof-globex' } };
    const state: AlgaState = { ...ALGA, mappings: [{ clientId: 'client-globex', billingProfileId: 'prof-globex', customerId: 'cus_linked' }],
      paymentMethods: [{ paymentMethodId: '', externalPaymentMethodId: 'pm_1', clientId: 'client-globex', billingProfileId: 'prof-globex', isDefault: true, isDeleted: false, status: 'active' }] };
    withCard.paymentMethods = [{ id: 'pm_1', type: 'card', created: 1, metadata: withCard.metadata, offSessionEvidence: true,
      card: { brand: 'visa', last4: '4242', expMonth: 12, expYear: 2040, fingerprint: null } }];
    serve([withCard, customer('cus_other', 'Nobody')], {
      cus_linked: { kind: 'linked', clientId: 'client-globex', billingProfileId: 'prof-globex' }, cus_other: { kind: 'none' },
    });
    mocks.getStripeImportReviewAction.mockResolvedValue({ success: true, data: { customers: [withCard, customer('cus_other', 'Nobody')], truncated: true, alga: state, billingEmailGaps: NO_GAPS,
      matches: { cus_linked: { kind: 'linked', clientId: 'client-globex', billingProfileId: 'prof-globex' }, cus_other: { kind: 'none' } } } });
    mocks.executeStripeImportAction.mockResolvedValue({ success: true, data: { alga: state, results: [{
      rowId: 'cus_linked', customerId: 'cus_linked', status: 'unchanged', methodsImported: 0, enrollment: 'failed',
      customerName: 'Globex', clientName: 'Globex', profileName: 'Main', error: 'Consent store offline',
    }] } });
    await open();
    expect(screen.getByText(/Only the first 2 Stripe customers are listed/)).toBeTruthy();
    expect(status('cus_linked')).toContain('Already linked');
    expect(el('stripe-import-enroll-cus_linked')).toBeNull();
    expect(button('stripe-import-execute').disabled).toBe(true);

    set('stripe-import-mode-cus_linked', 'update');
    fireEvent.click(el('stripe-import-enroll-cus_linked'));
    fireEvent.click(button('stripe-import-execute'));
    await waitFor(() => expect(el('stripe-import-results')).not.toBeNull());
    expect(mocks.executeStripeImportAction.mock.calls[0][0].rows).toMatchObject([{ customerId: 'cus_linked', attested: true }]);
    const report = el('stripe-import-results').textContent;
    expect(report).toContain('Globex → Globex / Main');
    expect(report).toContain('Consent store offline');
    expect(report).toContain('Nobody: Not imported');
    // Auto-pay was asked for and failed; the unsent customer is not counted.
    expect(toast.success).not.toHaveBeenCalled();
    expect(el('stripe-import-summary').textContent).toContain('No customers were imported. Failed: 1.');
    // The list is still there to carry on with.
    await waitFor(() => expect(el('stripe-import-mode-cus_other').disabled).toBe(false));
    set('stripe-import-mode-cus_other', 'link');
  });
});

describe('StripeCustomerImport summary after import', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  const result = (id: string, rowStatusValue: ImportRowResult['status'], extra: Partial<ImportRowResult> = {}): ImportRowResult => ({
    rowId: id, customerId: id, status: rowStatusValue, methodsImported: 0, enrollment: 'not-requested',
    customerName: null, clientName: null, profileName: null, ...extra,
  });

  async function importTwo(results: ImportRowResult[]) {
    serve([customer('cus_a', 'First'), customer('cus_b', 'Second')], {
      cus_a: { kind: 'match', matchedBy: 'name', clientId: 'client-globex', billingProfileId: 'prof-globex' },
      cus_b: { kind: 'match', matchedBy: 'name', clientId: 'client-acme', billingProfileId: 'prof-hq' },
    });
    mocks.executeStripeImportAction.mockResolvedValue({ success: true, data: { results, alga: ALGA } });
    await open();
    fireEvent.click(button('stripe-import-execute'));
    await waitFor(() => expect(el('stripe-import-results')).not.toBeNull());
    return el('stripe-import-results').closest<HTMLElement>('[role="alert"]')!;
  }

  it('reports success as before when every customer succeeded', async () => {
    const alert = await importTwo([result('cus_a', 'imported'), result('cus_b', 'unchanged')]);
    expect(toast.success).toHaveBeenCalledWith('Import finished');
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(el('stripe-import-summary')).toBeNull();
    expect(alert.className).not.toMatch(/border-(warning|destructive)/);
  });

  it('warns with both counts when some customers failed', async () => {
    const alert = await importTwo([result('cus_a', 'imported'), result('cus_b', 'failed', { error: 'Card store offline' })]);
    const message = 'Import finished with failures. Succeeded: 1. Failed: 1.';
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(message, { icon: '⚠️' });
    expect(el('stripe-import-summary').textContent).toBe(message);
    expect(alert.className).toContain('border-warning');
    expect(el('stripe-import-results').textContent).toContain('Card store offline');
  });

  it('says nothing was imported when every customer failed', async () => {
    const alert = await importTwo([result('cus_a', 'failed'), result('cus_b', 'changed')]);
    const message = 'Import failed. No customers were imported. Failed: 2.';
    expect(toast.error).toHaveBeenCalledWith(message);
    expect(toast.success).not.toHaveBeenCalled();
    expect(el('stripe-import-summary').textContent).toBe(message);
    expect(alert.className).toContain('border-destructive');
    // Customers are still read again after a failed import.
    await waitFor(() => expect(mocks.readStripeImportCustomersAction).toHaveBeenCalledTimes(2));
  });

  it.each<[string, ImportRowResult[], ReturnType<typeof importOutcome>]>([
    ['nothing sent', [], { kind: 'succeeded', succeeded: 0, failed: 0 }],
    ['imported', [result('a', 'imported')], { kind: 'succeeded', succeeded: 1, failed: 0 }],
    ['unchanged', [result('a', 'unchanged')], { kind: 'succeeded', succeeded: 1, failed: 0 }],
    ['enrolled', [result('a', 'imported', { enrollment: 'enrolled' })], { kind: 'succeeded', succeeded: 1, failed: 0 }],
    ['already enrolled', [result('a', 'unchanged', { enrollment: 'already-enrolled' })], { kind: 'succeeded', succeeded: 1, failed: 0 }],
    ['failed', [result('a', 'failed')], { kind: 'none', succeeded: 0, failed: 1 }],
    ['changed', [result('a', 'changed')], { kind: 'none', succeeded: 0, failed: 1 }],
    ['skipped', [result('a', 'skipped')], { kind: 'none', succeeded: 0, failed: 1 }],
    ['imported, enrollment failed', [result('a', 'imported', { enrollment: 'failed' })], { kind: 'partial', succeeded: 0, failed: 1 }],
    ['imported, not eligible', [result('a', 'imported', { enrollment: 'not-eligible' })], { kind: 'partial', succeeded: 0, failed: 1 }],
    ['unchanged, enrollment failed', [result('a', 'unchanged', { enrollment: 'failed' })], { kind: 'none', succeeded: 0, failed: 1 }],
    ['one of each', [result('a', 'unchanged'), result('b', 'failed')], { kind: 'partial', succeeded: 1, failed: 1 }],
  ])('counts %s', (_name, results, expected) => {
    expect(importOutcome(results)).toEqual(expected);
  });
});

describe('StripeCustomerImport missing billing email warning', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  const onGlobex: MatchOutcome = { kind: 'match', matchedBy: 'name', clientId: 'client-globex', billingProfileId: 'prof-globex' };

  it('warns while Stripe is still being read', async () => {
    serve([customer('cus_one', 'Globex')], { cus_one: onGlobex }, { billingProfileIds: ['prof-globex'], clientIds: ['client-globex'] });
    mocks.readStripeImportCustomersAction.mockImplementation(() => new Promise(() => {}));
    ({ container } = render(<StripeCustomerImport />));
    fireEvent.click(button('stripe-import-open'));
    await waitFor(() => expect(el('stripe-import-table')).not.toBeNull());
    expect(status('cus_one')).toContain('Reading from Stripe');
    expect(warned('cus_one')).toBe(true);
  });

  it('follows the choice without calling the server, and leaves the row importable', async () => {
    serve([customer('cus_one', 'Solo')], { cus_one: onGlobex }, { billingProfileIds: ['prof-globex', 'prof-east'], clientIds: ['client-globex'] });
    mocks.executeStripeImportAction.mockResolvedValue({ success: true, data: { results: [], alga: ALGA } });
    await open();
    expect(warned('cus_one')).toBe(true);
    expect(status('cus_one')).toContain('Ready');
    const calls = serverCalls();

    set('stripe-import-mode-cus_one', 'skip');
    expect(warned('cus_one')).toBe(false);
    set('stripe-import-mode-cus_one', 'link');
    set('stripe-import-client-cus_one', 'client-acme');
    // Headquarters has an email, so it depends on which profile is picked.
    expect(warned('cus_one')).toBe(false);
    set('stripe-import-profile-cus_one', 'prof-east');
    expect(warned('cus_one')).toBe(true);
    set('stripe-import-profile-cus_one', 'prof-hq');
    expect(warned('cus_one')).toBe(false);
    set('stripe-import-mode-cus_one', 'create');
    expect(warned('cus_one')).toBe(false);
    set('stripe-import-client-email-cus_one', '  ');
    expect(warned('cus_one')).toBe(true);
    expect(serverCalls()).toEqual(calls);

    expect(status('cus_one')).toContain('Ready');
    expect(button('stripe-import-execute').disabled).toBe(false);
    fireEvent.click(button('stripe-import-execute'));
    await waitFor(() => expect(mocks.executeStripeImportAction).toHaveBeenCalledTimes(1));
    expect(mocks.executeStripeImportAction.mock.calls[0][0].rows).toMatchObject([{ customerId: 'cus_one' }]);
  });

  it.each([
    ['applies the gaps returned by the import', { billingEmailGaps: NO_GAPS }, false],
    ['keeps the previous gaps when the import returns none', {}, true],
  ])('%s', async (_name, returned, stillWarned) => {
    serve([customer('cus_one', 'Globex'), customer('cus_two', 'Other')], { cus_one: onGlobex, cus_two: { kind: 'none' } },
      { billingProfileIds: ['prof-globex'], clientIds: ['client-globex'] });
    mocks.executeStripeImportAction.mockResolvedValue({ success: true, data: { results: [], alga: ALGA, ...returned } });
    await open();
    set('stripe-import-mode-cus_two', 'link');
    set('stripe-import-client-cus_two', 'client-globex');
    expect(warned('cus_two')).toBe(true);

    fireEvent.click(button('stripe-import-execute'));
    await waitFor(() => expect(el('stripe-import-results')).not.toBeNull());
    expect(warned('cus_two')).toBe(stillWarned);
  });
});

describe('missingBillingEmail', () => {
  const index = (gaps: Partial<BillingEmailGaps>) => indexBillingEmailGaps({ ...NO_GAPS, ...gaps }, [
    ...ALGA.profiles,
    { clientId: 'client-retired', billingProfileId: 'prof-retired', clientName: 'Retired', profileName: 'Old', isActive: false, currency: 'usd' },
  ]);
  const plan = (target: RowTarget, extra: Partial<RowPlan> = {}) => ({ target, ...extra }) as RowPlan;
  const profile = (billingProfileId: string, clientId = 'client-acme') => plan({ kind: 'profile', clientId, billingProfileId });
  const chosen = (clientId?: string) => plan({ kind: 'unset', clientId });
  const newClient = (billingEmail: string, existingClientId?: string) => plan(
    // The row's own field is not what is used: rows sharing a new client take the first row's email.
    { kind: 'new-client', name: 'New', billingEmail: 'typed@on.row', profileName: '' },
    { newClient: { name: 'New', billingEmail, primary: false }, existingClientId },
  );

  it('judges an existing profile by the profile, and a client without one by the client', () => {
    expect(missingBillingEmail(profile('prof-east'), index({ billingProfileIds: ['prof-east'] }))).toBe(true);
    expect(missingBillingEmail(profile('prof-hq'), index({ billingProfileIds: ['prof-east'], clientIds: ['client-acme'] }))).toBe(false);
    expect(missingBillingEmail(profile(''), index({ clientIds: ['client-acme'] }))).toBe(true);
    expect(missingBillingEmail(profile(''), index({}))).toBe(false);
  });

  it('judges a new profile by the client', () => {
    const target = plan({ kind: 'new-profile', clientId: 'client-acme', profileName: 'West' });
    expect(missingBillingEmail(target, index({ clientIds: ['client-acme'] }))).toBe(true);
    expect(missingBillingEmail(target, index({ billingProfileIds: ['prof-hq', 'prof-east'] }))).toBe(false);
  });

  it('warns for a client with no profile picked only when every active profile is a gap', () => {
    expect(missingBillingEmail(chosen('client-acme'), index({ billingProfileIds: ['prof-east'], clientIds: ['client-acme'] }))).toBe(false);
    expect(missingBillingEmail(chosen('client-acme'), index({ billingProfileIds: ['prof-hq', 'prof-east'] }))).toBe(true);
    expect(missingBillingEmail(chosen('client-retired'), index({ clientIds: ['client-retired'] }))).toBe(true);
    expect(missingBillingEmail(chosen('client-retired'), index({}))).toBe(false);
  });

  it('warns for a new client only when its email is blank and the name is free', () => {
    expect(missingBillingEmail(newClient(''), index({}))).toBe(true);
    expect(missingBillingEmail(newClient('ap@new.test'), index({}))).toBe(false);
    expect(missingBillingEmail(newClient('', 'client-acme'), index({}))).toBe(false);
  });

  it('never warns for a skipped row or before a client is chosen', () => {
    const all = index({ billingProfileIds: ['prof-hq', 'prof-east'], clientIds: ['client-acme'] });
    expect(missingBillingEmail(plan({ kind: 'skip' }), all)).toBe(false);
    expect(missingBillingEmail(chosen(), all)).toBe(false);
    expect(missingBillingEmail(chosen(''), all)).toBe(false);
  });
});

describe('review list ordering and file fill', () => {
  it('puts rows needing a choice first, linked rows last, and keeps one client together', () => {
    const customers = [customer('cus_linked', 'Aaa'), customer('cus_clear', 'Bbb'), customer('cus_open', 'Zzz'), customer('cus_acme2', 'Yyy'), customer('cus_acme1', 'Acme')];
    const order = initialOrder(customers, {
      cus_linked: { kind: 'linked', clientId: 'client-globex', billingProfileId: 'prof-globex' },
      cus_clear: { kind: 'match', matchedBy: 'name', clientId: 'client-globex', billingProfileId: 'prof-globex' },
      cus_open: { kind: 'none' },
      cus_acme1: acmeCandidates, cus_acme2: acmeCandidates,
    }, ALGA);
    expect(order).toEqual(['cus_acme1', 'cus_acme2', 'cus_open', 'cus_clear', 'cus_linked']);
  });

  it('does not guess between two lines for one customer and keeps both texts', () => {
    const fill = fillFromFile('Acme,East,cus_a\nGlobex,Main,cus_a\nAcme,East,cus_b\nAcme,East,cus_b', ALGA);
    expect(fill.ids).toEqual(['cus_a', 'cus_b']);
    expect(fill.choices.cus_a).toEqual({ kind: 'unset' });
    expect(fill.notes).toEqual({ cus_a: ['Acme,East,cus_a', 'Globex,Main,cus_a'] });
    expect(fill.choices.cus_b).toEqual({ kind: 'profile', clientId: 'client-acme', billingProfileId: 'prof-east' });
  });
});
