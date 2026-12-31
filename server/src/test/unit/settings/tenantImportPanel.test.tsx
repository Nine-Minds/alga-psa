/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import german from '../../../../public/locales/de/msp/settings.json';
import type { MigrationJobDetails, TenantImportReport, TenantImportReview, TenantImportStage, TransferGap } from '@/lib/migrations/types';
import type { TenantImportView } from '@/lib/migrations/tenantImportActions';

const actions = vi.hoisted(() => ({
  getTenantImport: vi.fn(), startTenantImport: vi.fn(), recheckTenantImport: vi.fn(), resumeTenantImport: vi.fn(), confirmTenantImport: vi.fn(), getTenantImportMode: vi.fn(),
}));
vi.mock('@/lib/migrations/tenantImportActions', () => actions);
vi.mock('@/lib/migrations/tenantImportMode', () => ({ getTenantImportMode: actions.getTenantImportMode }));
vi.mock('@/lib/migrations/migrationActions', () => ({ cancelMigrationJob: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({ default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a> }));
const t = (key: string, options?: { defaultValue: string; [name: string]: unknown }) =>
  (options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
const translation = { t, i18n: { language: 'en' } };
const useTranslation = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation }));

import TenantImportPanel from '@/components/settings/migrations/TenantImportPanel';
import TenantImportBanner from '@/components/settings/migrations/TenantImportBanner';
import { TENANT_IMPORT_BLOCKER_COPY, tenantImportBlockerMessage } from '@/components/settings/migrations/migrationUi';

const gaps: TransferGap[] = [
  { category: 'money', code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'purchasing', reason: 'deferred', detail: 'server prose' },
  { category: 'changed', code: 'ARRIVES_UNSCHEDULED', entity: 'calendar_entries', count: 7, reason: 'deferred', detail: 'server prose' },
  { category: 'changed', code: 'ARRIVES_OFF', entity: 'time_rules', count: 2, reason: 'deferred', detail: 'server prose' },
  { category: 'files', code: 'FILE_UNREADABLE', reason: 'attachment_unreadable', detail: 'server prose', occurrences: 2, names: ['photo.png', 'scan.pdf'] },
  { category: 'unknown', reason: 'deferred', detail: 'In the words of the package' },
];
const review = (over: Partial<TenantImportReview> = {}): TenantImportReview => ({
  state: 'ready', digest: 'a', packageId: 'p', exportedAt: '2026-12-20T10:00:00.000Z', fingerprint: 'print', counts: { tickets: 12 }, gaps, blockers: [], found: [],
  people: { arriving: 4, matched: ['kim@example.test'], activeElsewhere: ['robin@example.test'] },
  duplicates: [{ area: 'organizations', count: 1, names: ['Acme'] }], rolesChanging: [{ name: 'Technician', side: 'staff' }], ...over,
});
const report: TenantImportReport = {
  sha256: 'a', packageId: 'p', counts: { tickets: 12 }, currencies: { USD: { total: '10500', tax: '500', paid: '3500', appliedCredit: '1000', outstanding: '6000' } },
  partial: true, gaps, acceptedBy: 'u', acceptedAt: '2026-12-21T10:00:00.000Z', adjustments: { CLIENT_RENAMED: ['Acme'], TICKET_RENUMBERED: ['TIC0078 → TIC0080'], FOLDER_LEFT_OUT: ['/Attachments', '/Attachments'], TIME_SHEET_KEPT: ['Kim Colleague 2027-02-01'],
    SET_ASIDE: ['person_roles', 'permissions:ticket:read', 'role_grants', 'workflow_versions', 'workflow_versions', 'labor_cost_rates'] }, kept: [],
  made: [{ area: 'tickets', count: 1, names: ['Called in meanwhile'] }],
};
const changed = vi.fn();
async function show(stage: TenantImportStage, view: Partial<TenantImportView>, details: Partial<MigrationJobDetails> = {}) {
  actions.getTenantImport.mockResolvedValue({ review: null, started: null, held: false, stop: null, canManage: true, report: null, confirmed: null, ...view });
  render(<TenantImportPanel onStateChanged={changed} details={{ migrationJobId: 'job', state: 'transfer_review', updatedAt: 'now', tenantImport: stage, entityCounts: {}, failureCode: null, error: null, ...details } as MigrationJobDetails} />);
  await screen.findByTestId('tenant-import-panel');
}
const button = (id: string) => document.getElementById(id) as HTMLButtonElement | null;
const said = () => document.body.textContent ?? '';

describe('the screens of a full tenant import', () => {
  beforeEach(() => { vi.clearAllMocks(); useTranslation.mockReturnValue(translation); actions.startTenantImport.mockResolvedValue({ ok: true }); });
  afterEach(cleanup);

  it('lists everything that stays behind, money first, and starts only once it is accepted', async () => {
    await show('review', { review: review() });
    expect(said()).toContain('Purchase orders and vendor bills: the format does not carry these billing records');
    expect(said()).toContain('Calendar entries (7): they arrive cancelled');
    expect(said()).toContain('Time period rules (2): they arrive switched off');
    expect(said()).toContain('workflows are paused and automatic invoicing is off');
    expect(said()).toContain('photo.png, scan.pdf');
    expect(said()).toContain('In the words of the package');
    expect(said()).not.toContain('server prose');
    expect(said().indexOf('Billing and money')).toBeLessThan(said().indexOf('photo.png'));
    for (const text of ['kim@example.test', 'robin@example.test', 'Technician', 'Acme']) expect(said()).toContain(text);

    expect(button('tenant-import-start-button')!.disabled).toBe(true);
    fireEvent.click(document.getElementById('tenant-import-accept-checkbox')!);
    expect(button('tenant-import-start-button')!.disabled).toBe(false);
    fireEvent.click(button('tenant-import-start-button')!);
    expect(actions.startTenantImport).not.toHaveBeenCalled();
    fireEvent.click(await waitFor(() => button('tenant-import-start-dialog-confirm')!));
    await waitFor(() => expect(actions.startTenantImport).toHaveBeenCalledWith('job', { fingerprint: 'print', acceptGaps: true, acceptReplacements: false }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
  });

  it('names the side of a client-portal role in the language of the reader, and still shows roles stored as text', async () => {
    const inGerman = (key: string, options?: { defaultValue: string; [name: string]: unknown }) => {
      const text = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], german);
      return t(key, { ...options, defaultValue: typeof text === 'string' ? text : options?.defaultValue ?? key });
    };
    useTranslation.mockReturnValue({ t: inGerman, i18n: { language: 'de' } });
    await show('review', { review: review({ rolesChanging: [{ name: 'Technician', side: 'staff' }, { name: 'Finance', side: 'client_portal' }, 'Dispatcher'] }) });
    expect(said()).toContain('kann sich dadurch ändern: Technician, Finance (Kundenportal), Dispatcher. Die Rolle Admin');
    expect(said()).not.toContain('client portal');
  });

  it('names every record that is replaced by both names, and starts only once that is agreed to as well', async () => {
    const recheck = () => button('tenant-import-recheck-button'), box = () => document.getElementById('tenant-import-replace-checkbox') as HTMLInputElement | null;
    const click = (id: string) => fireEvent.click(document.getElementById(id)!);
    await show('review', { review: review() });
    expect(said()).not.toContain('Records here that the import replaces');
    expect([box(), recheck()]).toEqual([null, null]);
    cleanup();

    const vendors = Array.from({ length: 60 }, (_, index) => ({ entity: 'suppliers' as const, id: `v${index}`, name: `vendor ${index}`, packageRecordId: `p${index}`, incoming: `Vendor ${index}` }));
    await show('review', { review: review({ replaces: {
      records: [{ entity: 'services', id: 'a', name: 'Some router', packageRecordId: 'p', incoming: 'Router', code: 'sku', value: 'RT-1' }, ...vendors,
        { entity: 'inventory_locations', id: 'l', name: 'Main', packageRecordId: 'm', incoming: 'Main' }],
      codes: [{ id: 'b', name: 'Scanned router', code: 'barcode', value: '0500', incoming: 'Router' }],
    } }) });
    expect(said()).toContain('Products: 1. Their prices, vendor prices, stock settings and kit components are replaced too.');
    expect(said()).toContain('“Some router” becomes “Router” (same SKU: RT-1)');
    // All of them, not a sample.
    for (const { name, incoming } of vendors) expect(said()).toContain(`“${name}” becomes “${incoming}”`);
    expect(said()).toContain('“Main” becomes “Main”');
    // The second product stays what it is, so it is not among the replaced ones.
    expect(said()).toContain('Products that only lose a SKU or barcode: 1.');
    expect(said()).toContain('“Scanned router” loses the barcode 0500 to “Router”');
    expect(said()).not.toContain('“Scanned router” becomes');
    expect(recheck()).not.toBeNull();

    click('tenant-import-accept-checkbox');
    expect(button('tenant-import-start-button')!.disabled).toBe(true);
    click('tenant-import-replace-checkbox');
    expect(button('tenant-import-start-button')!.disabled).toBe(false);
    click('tenant-import-start-button');
    fireEvent.click(await waitFor(() => button('tenant-import-start-dialog-confirm')!));
    await waitFor(() => expect(actions.startTenantImport).toHaveBeenCalledWith('job', { fingerprint: 'print', acceptGaps: true, acceptReplacements: true }));
  });

  it('says which products and supplier offers here lose their marketplace pricing, and asks for consent to it', async () => {
    const offer = { entity: 'marketplace_supplier_offers' as const, id: 'o', name: 'Seat here', packageRecordId: 'q', incoming: 'Seat, monthly' };
    const product = { entity: 'services' as const, id: 'a', name: 'Seat', packageRecordId: 'p', incoming: 'Business seat', code: 'sku' as const, value: 'SEAT-1' };
    await show('review', { review: review({ gaps: [], replaces: { records: [{ ...product, pricing: true }, { ...product, id: 'b', name: 'Cable' }, offer], codes: [] } }) });
    expect(said()).toContain('Products: 2.');
    expect(said()).toMatch(/marketplace pricing of the package: 1\. Their own pricing rules are switched off and their own supplier offers unlinked\.Seat(?!”)/);
    expect(said()).toContain('To keep a record as it is');
    cleanup();

    // An offer can be here without its product.
    await show('review', { review: review({ gaps: [], replaces: { records: [offer], codes: [] } }) });
    expect(said()).toContain('Marketplace supplier offers: 1. The package has the same ones, so these take over its values, product and costs. Other costs entered here no longer count.');
    expect(said()).toContain('“Seat here” becomes “Seat, monthly”');
    expect(said()).not.toMatch(/marketplace pricing of the package|To keep a record as it is/);
    expect(button('tenant-import-start-button')!.disabled).toBe(true);
    fireEvent.click(document.getElementById('tenant-import-replace-checkbox')!);
    expect(button('tenant-import-start-button')!.disabled).toBe(false);
  });

  it('asks again when the list changed after it was agreed to', async () => {
    const replaces = { records: [{ entity: 'suppliers' as const, id: 'v', name: 'acme', packageRecordId: 'p', incoming: 'Acme' }], codes: [] };
    const view = { started: null, held: false, stop: null, canManage: true, report: null, confirmed: null };
    const details = (updatedAt: string) => ({ migrationJobId: 'job', state: 'transfer_review', updatedAt, tenantImport: 'review', entityCounts: {}, failureCode: null, error: null }) as MigrationJobDetails;
    actions.getTenantImport.mockResolvedValue({ ...view, review: review({ gaps: [], replaces }) });
    const { rerender } = render(<TenantImportPanel onStateChanged={changed} details={details('1')} />);
    await screen.findByTestId('tenant-import-panel');
    fireEvent.click(document.getElementById('tenant-import-replace-checkbox')!);
    expect(button('tenant-import-start-button')!.disabled).toBe(false);

    actions.getTenantImport.mockResolvedValue({ ...view, review: review({ gaps: [], replaces, replacesChanged: true, fingerprint: 'other' }) });
    rerender(<TenantImportPanel onStateChanged={changed} details={details('2')} />);
    await waitFor(() => expect(said()).toContain('The import did not start, and nothing was imported.'));
    await waitFor(() => expect(button('tenant-import-start-button')!.disabled).toBe(true));
  });

  it('says how many clocks arrive paused and what starts one again, in the review and after it', async () => {
    const paused: TransferGap = { category: 'changed', code: 'ARRIVES_PAUSED', entity: 'tickets', count: 3, reason: 'deferred', detail: 'server prose' };
    await show('review', { review: review({ gaps: [...gaps, paused], reminders: ['Remind the team'] }) });
    expect(said()).toContain('Tickets (3)');
    expect(said()).toContain('on the day a ticket is due: Remind the team.');
    cleanup();
    await show('partial', { review: review(), report: { ...report, gaps: [...gaps, paused], adjustments: { PROJECT_RENUMBERED: ['PRJ-1 → PRJ-7'], ASSET_PREFIX_TAKEN: ['Acme: ACM'] } } });
    expect(said()).toContain('whose SLA clock arrived paused (3)');
    expect(said()).toContain('PRJ-1 → PRJ-7');
    expect(said()).toContain('Acme: ACM');
    cleanup();
    await show('review', { review: review() });
    expect(said()).not.toContain('on the day a ticket is due');
  });

  it('offers no action to somebody who may only read', async () => {
    await show('review', { review: review(), canManage: false });
    expect(button('tenant-import-start-button')).toBeNull();
  });

  it('names the work in the way, or what is wrong with the package, and never calls it a failure', async () => {
    await show('not_fresh', { review: review({ state: 'not_fresh', found: [{ area: 'tickets', count: 7, names: ['One', 'Two'] }] }) });
    expect(said()).toContain('Tickets: 7 (One, Two, …)');
    expect(said()).not.toMatch(/fail/i);
    expect(button('tenant-import-recheck-button')).not.toBeNull();
    cleanup();
    await show('blocked', { review: review({ state: 'blocked', blockers: [{ code: 'TRANSFER_ROLE_RESERVED', entity: 'roles' }, { code: 'TRANSFER_OWNER_MISSING', entity: 'tickets' }] }) });
    expect(said()).toContain('A role in the package uses a name that is reserved');
    expect(said()).toContain('Tickets: some records have no client');
    expect(said()).not.toMatch(/fail/i);
  });

  it('says that the workspace is on hold without blaming the package, and offers to check again', async () => {
    actions.recheckTenantImport.mockResolvedValue({ ok: false, code: 'ON_HOLD' });
    await show('blocked', { review: review({ state: 'blocked', blockers: [{ code: 'TENANT_SUSPENDED' }] }) });
    expect(said()).toContain(TENANT_IMPORT_BLOCKER_COPY.TENANT_SUSPENDED);
    expect(said()).not.toContain('This package cannot be imported');
    fireEvent.click(button('tenant-import-recheck-button')!);
    await waitFor(() => expect(said()).toContain('Finish that import first, then check this package again.'));
  });

  it('offers to resume an import that stopped', async () => {
    actions.resumeTenantImport.mockResolvedValue({ ok: false, code: 'NOT_READY' });
    await show('stopped', { review: review(), held: true, stop: { failed: { ticket_comments: 1200, tickets: 22 }, code: 'RECORDS_FAILED', blockers: [], detail: null, records: [
      { entity: 'tickets', name: 'TIC0077 Transferred request', reason: 'MISSING_VALUE', detail: 'null value in column "board_id" violates not-null constraint' },
      { entity: 'tickets', name: 'TIC0078', reason: 'OTHER', detail: 'BOARD_STATUS_INVALID' },
      { entity: 'ticket_comments', name: 'Customer message', reason: 'DEPENDENCY', detail: 'Unapplied tickets' }] } },
    { state: 'failed', error: 'Transfer incomplete. Review failed record outcomes and resume with the same package.' });
    expect(said()).toContain('nothing is imported twice');
    const list = screen.getByTestId('tenant-import-failures').textContent!;
    expect(list).toContain('Tickets: 22');
    expect(list).toContain('TIC0077 Transferred request: a value that is required here is missing');
    // A failure with copy of its own says that instead.
    expect(list).toContain('TIC0078: The selected status is not valid for the destination board');
    expect(list).toContain('Not named here: 20');
    expect(list).toContain('1,200');
    expect(list).toContain('Customer message: a record it belongs to was not imported');
    // The worker's own words are only for support.
    expect(list).not.toContain('violates');
    expect(said()).not.toContain('Transfer incomplete');
    expect(document.querySelector('details')!.textContent).toContain('violates not-null constraint');
    fireEvent.click(button('tenant-import-resume-button')!);
    await waitFor(() => expect(said()).toContain('The import moved on in the meantime'));
  });

  it('says why it stopped when no record failed', async () => {
    const stop = { failed: {}, records: [], blockers: [], detail: null };
    await show('stopped', { held: true, stop: { ...stop, code: 'NOT_RECONCILED', difference: { entity: 'invoices', name: 'INV-7' }, detail: 'invoices did not match' } });
    expect(said()).toContain('What was imported does not match the package. The first one that differs: Invoices – INV-7.');
    cleanup();
    await show('stopped', { stop: { ...stop, code: 'BLOCKED', blockers: [{ code: 'TRANSFER_OWNER_MISSING', entity: 'tickets' }] } });
    expect(said()).toContain('Tickets: some records have no client');
    cleanup();
    await show('stopped', { stop: { ...stop, code: 'PERMISSION_DENIED' } });
    expect(said()).toContain('You need permission to manage imports');
    cleanup();
    await show('stopped', { stop: { ...stop, code: null } });
    expect(document.querySelector('details')).toBeNull();
  });

  it('shows the reconciled totals and what was made meanwhile, and calls a partial import partial', async () => {
    actions.confirmTenantImport.mockResolvedValue({ ok: true });
    await show('confirm', { review: review(), report, held: true, started: { by: 'Dana', at: '2026-12-21T10:00:00.000Z' } }, { state: 'completed' });
    for (const text of ['$105.00', '$60.00', 'Called in meanwhile', 'Accepted by Dana', '(imported)', 'TIC0078 → TIC0080', 'left out (2): /Attachments.', 'Kim Colleague 2027-02-01',
      'were not taken over: 3.', 'the workflows here keep their own: 2.', 'their own here were left out: 1.']) expect(said()).toContain(text);
    fireEvent.click(button('tenant-import-confirm-button')!);
    await waitFor(() => expect(actions.confirmTenantImport).toHaveBeenCalledWith('job'));
    cleanup();
    await show('partial', { review: review(), report, confirmed: { by: 'Dana', at: '2026-12-21T11:00:00.000Z' } }, { state: 'completed' });
    expect(said()).toContain('This workspace was imported in part');
    expect(said()).toContain('photo.png, scan.pdf');
    expect(button('tenant-import-next-users-link')).not.toBeNull();
    expect(button('tenant-import-next-schedule-link')).not.toBeNull();
    expect(said()).toContain('Switch on the checklist, asset maintenance and time period rules');
    expect(button('tenant-import-confirm-button')).toBeNull();
  });

  it('shows what stock, orders and materials add up to, and says when levels were off at the source', async () => {
    const amounts = { ordered: '320000', received: '300000', landedCosts: '1200', billed: '301200', sold: '41700', soldInvoiced: '9900', materialsBilled: '9900', materialsUnbilled: '2800' };
    const commerce = { stock: { onHand: '1095', reserved: '2', held: '0', levelsOffLedger: { source: 3, restored: 3 } }, money: { USD: amounts } };
    await show('confirm', { review: review(), report: { ...report, commerce }, held: true }, { state: 'completed' });
    for (const text of ['Items in stock: 1,095. Reserved for orders: 2.', 'in the exported workspace: 3.', '“Rebuild stock caches”', '$3,200.00', '$3,012.00', '$28.00']) expect(said()).toContain(text);
    cleanup();
    await show('confirm', { review: review(), report: { ...report, commerce: { ...commerce, stock: { ...commerce.stock, levelsOffLedger: { source: 0, restored: 0 } } } }, held: true }, { state: 'completed' });
    expect(said()).not.toContain('Rebuild stock caches');
    cleanup();
    // A tenant without any of it sees the screen it always had.
    await show('confirm', { review: review(), report, held: true }, { state: 'completed' });
    expect(said()).not.toContain('Stock, orders and materials');
  });

  it('counts contract templates and presets, and says what stops a new contract as it did at the source', async () => {
    const contractTemplates = { templates: { published: 3, draft: 1 }, presets: 2, contracts: 5, incompleteCurrencies: 1, brokenDiscounts: 1 };
    const own = 'Contract templates: 4 (3 published, 1 draft, 0 archived).';
    await show('confirm', { review: review(), report: { ...report, contractTemplates }, held: true }, { state: 'completed' });
    for (const text of ['Contract templates and presets', own, 'Contract line presets: 2.', 'Client contracts linked to the template they were made from: 5.',
      'Further currencies of templates that lack an amount', 'Default discounts for a line or service that was deleted']) expect(said()).toContain(text);
    cleanup();
    await show('confirm', { review: review(), report: { ...report, contractTemplates: { templates: {}, presets: 2, contracts: 0, incompleteCurrencies: 0, brokenDiscounts: 0 } }, held: true }, { state: 'completed' });
    expect(said()).toContain('Contract line presets: 2.');
    expect(said()).not.toMatch(/Contract templates: |linked to the template|Further currencies|Default discounts/);
    cleanup();
    await show('confirm', { review: review(), report, held: true }, { state: 'completed' });
    expect(said()).not.toContain('Contract templates and presets');
  });

  it('counts marketplace pricing rules, and names what the switched-off ones wait for', async () => {
    const marketplacePricing = { policies: { active: 2, archived: 1 }, assignments: { on: 3, held: 1 }, quantityLinks: { on: 0, held: 4 }, waitsFor: { count: 3, names: ['Backup, yearly (example_provider)', 'Seats (example_provider)'] },
      calculations: 1200, publications: 7, invoices: 5, disagreements: 2 };
    await show('confirm', { review: review(), report: { ...report, marketplacePricing }, held: true }, { state: 'completed' });
    for (const text of ['Marketplace pricing', 'Pricing policies: 2 active, 1 archived.', 'Pricing rules of products and contracts: 3 active, 1 waiting for a provider.', 'Quantity links of contracts: 0 active, 4 waiting for a provider.',
      'they need its offers or subscriptions: Backup, yearly (example_provider), Seats (example_provider), …. After you connect the provider here, set the offer or subscription again',
      'Price calculations: 1,200. Published prices: 7. Invoices with their costs and margins: 5.', 'contradicted each other in the exported workspace: 2.']) expect(said()).toContain(text);
    cleanup();
    const none = { on: 0, held: 0 };
    await show('confirm', { review: review(), report: { ...report, marketplacePricing: { ...marketplacePricing, assignments: none, quantityLinks: none, waitsFor: { count: 0, names: [] }, calculations: 0, publications: 0, invoices: 0, disagreements: 0 } }, held: true }, { state: 'completed' });
    expect(said()).toContain('Pricing policies: 2 active, 1 archived.');
    expect(said()).not.toMatch(/waiting for a provider|Rules that wait|Price calculations|contradicted each other/);
    cleanup();
    await show('confirm', { review: review(), report, held: true }, { state: 'completed' });
    expect(said()).not.toContain('Marketplace pricing');
  });

  it('names a product and a supplier offer whose own pricing gave way, each once', async () => {
    const adjustments = { PRODUCT_PRICING_REPLACED: ['Backup', 'Backup'], OFFER_COSTS_REPLACED: ['Mail archive'] };
    await show('partial', { review: review(), report: { ...report, adjustments } });
    expect(said()).toContain('own supplier offers unlinked: Backup.');
    expect(said()).toContain('Other costs entered here no longer count: Mail archive.');
    cleanup();
    await show('partial', { review: review(), report });
    expect(said()).not.toMatch(/offers unlinked|no longer count/);
  });

  it('shows hours, usage and discounts of contracts, and says when bucket periods were off at the source', async () => {
    const contractUsage = { buckets: { used: '236.25', overage: '40.75', rolledOver: '30', periodsOffHistory: 2 }, prepaid: { purchased: '72000', remaining: '340', scheduled: 1 }, usage: { recorded: '1140', billed: '100' }, discounts: 4 };
    await show('confirm', { review: review(), report: { ...report, contractUsage }, held: true }, { state: 'completed' });
    for (const text of ['Bucket hours in all periods: 3.94 used, 0.68 overage, 0.5 rolled over.', 'in the exported workspace: 2. Past periods stay as they were copied. The current period is recalculated from its entries every night.', 'Prepaid hours: 1,200 purchased, 5.67 left. Blocks waiting to be purchased: 1.', 'Usage totals: 1,140 not billed yet, 100 billed.', 'Discounts: 4.']) expect(said()).toContain(text);
    cleanup();
    await show('confirm', { review: review(), report: { ...report, contractUsage: { ...contractUsage, buckets: { ...contractUsage.buckets, periodsOffHistory: 0 }, discounts: 0 } }, held: true }, { state: 'completed' });
    expect(said()).not.toContain('Bucket periods that did not match');
    expect(said()).not.toContain('Discounts:');
    cleanup();
    await show('confirm', { review: review(), report, held: true }, { state: 'completed' });
    expect(said()).not.toContain('Included and prepaid hours');
  });

  it('names the record that keeps the import from being confirmed', async () => {
    actions.confirmTenantImport.mockResolvedValue({ ok: false, code: 'NOT_RECONCILED', difference: { entity: 'invoices', name: 'INV-7' } });
    await show('confirm', { review: review(), report, held: true }, { state: 'completed' });
    fireEvent.click(button('tenant-import-confirm-button')!);
    await waitFor(() => expect(said()).toContain('The first one that differs: Invoices – INV-7.'));
  });

  it('has a sentence for a blocker it does not know', () => {
    expect(tenantImportBlockerMessage({ code: 'SOMETHING_NEW' }, t)).toContain('SOMETHING_NEW');
    expect(tenantImportBlockerMessage({ code: 'TRANSFER_BILLING_NOT_APPLIED', entity: 'invoices' }, t)).toBe(TENANT_IMPORT_BLOCKER_COPY.TRANSFER_CAPABILITY_MISSING);
  });

  it('tells everybody signed in while the workspace is held, and links only those who may open the import', async () => {
    const { rerender } = render(<TenantImportBanner initialMode={{ active: true, migrationJobId: null }} />);
    expect(said()).toContain('Data from another workspace is being imported here');
    expect(button('tenant-import-banner-open-button')).toBeNull();
    rerender(<TenantImportBanner key="admin" initialMode={{ active: true, migrationJobId: 'job' }} />);
    expect(button('tenant-import-banner-open-button')).not.toBeNull();
    actions.getTenantImportMode.mockResolvedValue({ active: false, migrationJobId: null });
    window.dispatchEvent(new Event('tenant-import-changed'));
    await waitFor(() => expect(said()).toBe(''));
    // Every page mounts the banner: without an import it asks for no translations.
    cleanup();
    useTranslation.mockClear();
    render(<TenantImportBanner initialMode={{ active: false, migrationJobId: null }} />);
    expect(useTranslation).not.toHaveBeenCalled();
  });
});
