/**
 * T015 (plan 2026-11-09-asset-checkout-parity, S28): overdue checkouts are flagged and fire a date trigger.
 *
 * Real DB, real scan handler, real `asset.checkin_due` source and ledger. Only the event publisher is mocked,
 * so the assertions are on what the hourly date-trigger scan would publish.
 *  - an open checkout with an expected date and reminder_lead_days = N gives exactly one reminder emission and one
 *    due emission, each on its own day;
 *  - a rescan emits nothing new (date_trigger_emissions is unchanged);
 *  - moving the expected date (updateCheckoutExpectedCheckin, what the holder-row action calls) re-arms both phases;
 *  - a checked-in checkout emits nothing;
 *  - a loaner (product checkout) past its due date reads back is_overdue: true from the holder read model, and a
 *    future-dated one reads false, both from the one shared derivation.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { createDateTriggerScanHandler } from '../../../../packages/jobs/src/lib/handlers/dateTriggerScanHandler';
import { assetCheckinDueSource } from '../../../../packages/jobs/src/lib/dateTriggers/sources/assetCheckinDue';
import { updateCheckoutExpectedCheckin } from '../../../../shared/models/assetCheckoutModel';
import { buildEntityWebhookPayload } from '../../lib/eventBus/subscribers/webhook/webhookEntityPayload';
import { listWorkflowAssetOptionsAction } from '@ee/components/workflow-designer/workflowPickerServerActions';
import { DATE_TRIGGER_OCCURRENCE_RULES } from '../../../../shared/workflow/runtime/dateTriggerOccurrence';
import { loadHolderEquipment } from '../../../../shared/models/holderEquipmentModel';

const mocks = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: mocks.publish,
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

const picker = vi.hoisted(() => ({ knex: undefined as any, tenant: '' }));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_type: 'internal', tenant: picker.tenant }, { tenant: picker.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<any>(), createTenantKnex: async () => ({ knex: picker.knex, tenant: picker.tenant }),
}));

const HOOK_TIMEOUT = 180_000;
const LEAD_DAYS = 3;
const FIRST_DUE = '2026-12-20';
const SECOND_DUE = '2026-12-27';

describe('asset.checkin_due trigger and overdue read model (T015)', () => {
  let db: Knex;
  let trx: Knex.Transaction;
  let tenantId: string;
  let checkoutId: string;
  let closedCheckoutId: string;

  const scan = async (day: string) => {
    const handler = createDateTriggerScanHandler(undefined, () => new Date(`${day}T12:00:00.000Z`), async () => 'UTC', async () => ({ knex: trx }));
    await handler({ tenantId });
  };
  const emitted = () => mocks.publish.mock.calls
    .map(([event]) => event as { eventType: string; payload: Record<string, any> })
    .filter((event) => event.eventType === 'ASSET_CHECKIN_DUE' && event.payload.checkoutId === checkoutId);
  const ledger = async () => trx('date_trigger_emissions')
    .where({ tenant: tenantId, event_type: 'ASSET_CHECKIN_DUE', entity_id: checkoutId }).orderBy('occurs_on').select('dedupe_key', 'occurs_on');

  beforeAll(async () => {
    db = await createTestDbConnection();
  }, HOOK_TIMEOUT);
  afterAll(async () => { await db?.destroy(); }, HOOK_TIMEOUT);

  beforeEach(async () => {
    mocks.publish.mockReset();
    mocks.publish.mockResolvedValue(undefined);
    trx = await db.transaction();

    const tenantRow = await trx('tenants').first('tenant');
    if (!tenantRow) throw new Error('The integration database must have its standard tenant seed.');
    tenantId = String(tenantRow.tenant);
    await trx('tenant_settings').where({ tenant: tenantId }).update({ settings: trx.raw("COALESCE(settings, '{}'::jsonb) || '{\"timezone\":\"UTC\"}'::jsonb") });
    await trx('asset_checkout_settings').insert({ tenant: tenantId, reminder_lead_days: LEAD_DAYS })
      .onConflict('tenant').merge({ reminder_lead_days: LEAD_DAYS });

    const clientId = randomUUID();
    const assetId = randomUUID();
    const closedAssetId = randomUUID();
    const contactId = randomUUID();
    await trx('clients').insert({ tenant: tenantId, client_id: clientId, client_name: 'Checkin due fixture' });
    await trx('contacts').insert({ tenant: tenantId, contact_name_id: contactId, client_id: clientId, full_name: 'Pat Holder', contact_kind: 'person', email: `pat-${contactId.slice(0, 8)}@example.invalid` });
    for (const [id, name] of [[assetId, 'Open checkout laptop'], [closedAssetId, 'Returned laptop']] as const) {
      await insertTestAssets(trx, { tenant: tenantId, asset_id: id, asset_tag: `due-${id.slice(0, 8)}`, name, status: 'active', asset_type: 'workstation', client_id: clientId });
    }

    checkoutId = randomUUID();
    closedCheckoutId = randomUUID();
    const common = { tenant: tenantId, item_kind: 'asset', holder_kind: 'contact', holder_id: contactId, client_id: clientId, source: 'manual', quantity: 1 };
    await trx('checkouts').insert([
      // A bare date is stored as UTC midnight, like the check-out dialog does.
      { ...common, checkout_id: checkoutId, item_id: assetId, state: 'open', checked_out_at: '2026-12-01T09:00:00Z', expected_checkin_at: `${FIRST_DUE}T00:00:00Z` },
      { ...common, checkout_id: closedCheckoutId, item_id: closedAssetId, state: 'closed', checked_out_at: '2026-12-01T09:00:00Z', checked_in_at: '2026-12-10T09:00:00Z', expected_checkin_at: `${FIRST_DUE}T00:00:00Z` },
    ]);
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    // Every fixture lives in this transaction; rolling back leaves the shared test database untouched.
    await trx?.rollback().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('lists one reminder and one due occurrence for the open checkout and none for the checked-in one', async () => {
    const occurrences = await assetCheckinDueSource.findOccurrences(trx, tenantId, '2026-12-01', '2026-12-31');
    const forOpen = occurrences.filter((o) => o.entityId === checkoutId);
    expect(forOpen.map((o) => [o.payload.phase, o.occursOn, o.cycleKey])).toEqual([
      ['reminder', '2026-12-17', `reminder:${FIRST_DUE}`],
      ['due', FIRST_DUE, `due:${FIRST_DUE}`],
    ]);
    expect(occurrences.filter((o) => o.entityId === closedCheckoutId)).toEqual([]);
    // The names come from the source's own joins, not from a fixture.
    for (const occurrence of forOpen) {
      expect(occurrence.payload).toMatchObject({ holderName: 'Pat Holder', assetName: 'Open checkout laptop', clientName: 'Checkin due fixture' });
    }
  });

  it('resolves the holder display name for every holder kind in one findOccurrences call', async () => {
    const open = await trx('checkouts').where({ tenant: tenantId, checkout_id: checkoutId }).first('client_id', 'item_id');
    const clientId = open.client_id as string;
    const userId = randomUUID();
    const locationId = randomUUID();
    const holderAssetId = randomUUID();
    await trx('users').insert({ tenant: tenantId, user_id: userId, username: `holder-${userId.slice(0, 8)}`, first_name: ' Ada ', last_name: 'Lovelace', email: `ada-${userId.slice(0, 8)}@example.invalid`, hashed_password: 'x', user_type: 'internal' });
    await trx('client_locations').insert({ tenant: tenantId, location_id: locationId, client_id: clientId, location_name: 'Front desk', address_line1: '1 Main St', city: 'Town', country_code: 'US', country_name: 'United States' });
    await insertTestAssets(trx, { tenant: tenantId, asset_id: holderAssetId, asset_tag: 'HOLDER-TAG', name: '  ', status: 'active', asset_type: 'workstation', client_id: clientId });
    const mk = async (kind: string, holderId: string) => {
      const id = randomUUID();
      await trx('checkouts').insert({ tenant: tenantId, checkout_id: id, item_kind: 'product', item_id: randomUUID(), quantity: 1, holder_kind: kind, holder_id: holderId, client_id: clientId, source: 'manual', state: 'open', checked_out_at: '2026-12-01T09:00:00Z', expected_checkin_at: `${FIRST_DUE}T00:00:00Z` });
      return id;
    };
    const ids = {
      user: await mk('user', userId),
      location: await mk('location', locationId),
      asset: await mk('asset', holderAssetId),
      client: await mk('client', clientId),
      // A holder whose record is gone has no name (the event simply omits holderName).
      gone: await mk('contact', randomUUID()),
      // The id of a real contact must not resolve under a different holder kind.
      wrongKind: await mk('location', open.item_id),
    };
    const occurrences = await assetCheckinDueSource.findOccurrences(trx, tenantId, FIRST_DUE, FIRST_DUE);
    const nameOf = (id: string) => occurrences.find((o) => o.entityId === id && o.payload.phase === 'due')?.payload.holderName;
    expect(nameOf(ids.user)).toBe('Ada Lovelace');
    expect(nameOf(ids.location)).toBe('Front desk');
    expect(nameOf(ids.asset)).toBe('HOLDER-TAG');
    expect(nameOf(ids.client)).toBe('Checkin due fixture');
    expect(nameOf(ids.gone)).toBeUndefined();
    expect(nameOf(ids.wrongKind)).toBeUndefined();
  }, HOOK_TIMEOUT);

  it('carries the holder name from the source through the published event into the checkout.overdue payload (no injection)', async () => {
    await scan('2026-12-17');
    await scan(FIRST_DUE);
    const due = emitted().find((e) => e.payload.phase === 'due');
    expect(due?.payload.holderName).toBe('Pat Holder');
    expect(emitted().find((e) => e.payload.phase === 'reminder')?.payload.holderName).toBe('Pat Holder');
    const data = buildEntityWebhookPayload('checkout', 'ASSET_CHECKIN_DUE', 'checkout.overdue', due!.payload as any);
    expect(data).toMatchObject({ checkout_id: checkoutId, holder_kind: 'contact', holder_name: 'Pat Holder', expected_checkin_at: `${FIRST_DUE}T00:00:00.000Z` });
    expect(String(data?.holder_name).length).toBeGreaterThan(0);
  }, HOOK_TIMEOUT);

  it('emits one reminder and one due, dedupes a rescan, and re-arms when the expected date changes', async () => {
    await scan('2026-12-16');
    expect(emitted()).toHaveLength(0);

    await scan('2026-12-17');
    expect(emitted().map((e) => [e.payload.phase, e.payload.daysUntilDue])).toEqual([['reminder', LEAD_DAYS]]);
    await scan('2026-12-17');
    expect(emitted()).toHaveLength(1);

    await scan('2026-12-18');
    await scan('2026-12-19');
    expect(emitted()).toHaveLength(1);

    await scan(FIRST_DUE);
    expect(emitted().map((e) => e.payload.phase)).toEqual(['reminder', 'due']);
    await scan(FIRST_DUE);
    expect(emitted()).toHaveLength(2);
    expect(await ledger()).toHaveLength(2);
    // The checked-in checkout never emits, whichever day is scanned.
    expect(mocks.publish.mock.calls.some(([event]) => (event as any).payload?.checkoutId === closedCheckoutId)).toBe(false);
    for (const event of emitted()) {
      expect(event.payload).toMatchObject({ checkoutId, itemKind: 'asset', holderKind: 'contact', expectedCheckinAt: `${FIRST_DUE}T00:00:00.000Z` });
    }

    // Moving the date is a new occurrence for both phases; the old date stays quiet.
    await updateCheckoutExpectedCheckin(trx, tenantId, checkoutId, SECOND_DUE);
    await scan(FIRST_DUE);
    expect(emitted()).toHaveLength(2);

    await scan('2026-12-24');
    expect(emitted().map((e) => e.payload.phase)).toEqual(['reminder', 'due', 'reminder']);
    await scan(SECOND_DUE);
    expect(emitted().map((e) => e.payload.phase)).toEqual(['reminder', 'due', 'reminder', 'due']);
    expect(emitted()[3].payload.expectedCheckinAt).toBe(`${SECOND_DUE}T00:00:00.000Z`);
    await scan('2026-12-24');
    await scan(SECOND_DUE);
    expect(emitted()).toHaveLength(4);

    const rows = await ledger();
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((r: any) => r.dedupe_key)).size).toBe(4);
  }, HOOK_TIMEOUT);

  it('emits nothing for a checkout checked in before its date', async () => {
    await trx('checkouts').where({ tenant: tenantId, checkout_id: checkoutId }).update({ state: 'closed', checked_in_at: '2026-12-15T09:00:00Z' });
    for (const day of ['2026-12-17', FIRST_DUE]) await scan(day);
    expect(emitted()).toHaveLength(0);
    expect(await ledger()).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('flags a past-due loaner overdue and a future-dated one not, from the holder read model', async () => {
    const clientId = (await trx('checkouts').where({ tenant: tenantId, checkout_id: checkoutId }).first('client_id')).client_id as string;
    const contactId = (await trx('checkouts').where({ tenant: tenantId, checkout_id: checkoutId }).first('holder_id')).holder_id as string;
    const serviceType = await trx('service_types').where({ tenant: tenantId }).first('id');
    const serviceTypeId = serviceType?.id ?? randomUUID();
    if (!serviceType) await trx('service_types').insert({ id: serviceTypeId, tenant: tenantId, name: `Loaner type ${serviceTypeId.slice(0, 6)}`, is_active: true, order_number: 900 });
    const loaner = async (name: string, expected: string) => {
      const serviceId = randomUUID();
      await trx('service_catalog').insert({ service_id: serviceId, tenant: tenantId, service_name: name, description: 'T015 loaner', custom_service_type_id: serviceTypeId, billing_method: 'fixed', default_rate: 1000, unit_of_measure: 'each' });
      await trx('product_inventory_settings').insert({ tenant: tenantId, service_id: serviceId, track_stock: true, is_serialized: false, asset_role: 'accessory' });
      const id = randomUUID();
      await trx('checkouts').insert({ tenant: tenantId, checkout_id: id, item_kind: 'product', item_id: serviceId, quantity: 1, holder_kind: 'contact', holder_id: contactId, client_id: clientId, source: 'manual', state: 'open', checked_out_at: '2026-11-01T09:00:00Z', expected_checkin_at: expected });
      return id;
    };
    const lateId = await loaner('T015 late loaner', '2026-12-01T00:00:00Z');
    const futureId = await loaner('T015 future loaner', '2027-03-01T00:00:00Z');

    const result = await loadHolderEquipment(trx, tenantId, 'contact', contactId, { now: new Date('2026-12-13T12:00:00Z') });
    const byId = new Map(result.accessories.map((row) => [row.checkout_id, row]));
    expect(byId.get(lateId)?.is_overdue).toBe(true);
    expect(byId.get(futureId)?.is_overdue).toBe(false);
    // The open asset checkout (due 12-20) is not overdue yet on 12-13, and is overdue the day after.
    expect(result.assets.find((row) => row.checkout_id === checkoutId)?.is_overdue).toBe(false);
    const later = await loadHolderEquipment(trx, tenantId, 'contact', contactId, { now: new Date('2026-12-21T00:00:00Z') });
    expect(later.assets.find((row) => row.checkout_id === checkoutId)?.is_overdue).toBe(true);

    // Loaners are open checkouts too, so the trigger lists them (the late one is in the past, so it does not emit today).
    const occurrences = await assetCheckinDueSource.findOccurrences(trx, tenantId, '2026-11-01', '2027-03-31');
    expect(occurrences.filter((o) => o.entityId === lateId).map((o) => o.payload.phase)).toEqual(['reminder', 'due']);
    expect(occurrences.find((o) => o.entityId === lateId)?.payload).not.toHaveProperty('assetId');
  }, HOOK_TIMEOUT);

  it('gives the Run dialog asset picker the open checkout\'s expected date, matching the scan, and null once checked in', async () => {
    picker.knex = trx;
    picker.tenant = tenantId;
    const open = await trx('checkouts').where({ tenant: tenantId, checkout_id: checkoutId }).first('item_id', 'client_id', 'holder_id');
    const optionFor = async (assetId: string) => (await listWorkflowAssetOptionsAction()).find((o) => o.asset_id === assetId);

    expect((await optionFor(open.item_id))?.expected_checkin_at).toBe(FIRST_DUE);
    const closed = await trx('checkouts').where({ tenant: tenantId, checkout_id: closedCheckoutId }).first('item_id');
    expect((await optionFor(closed.item_id))?.expected_checkin_at).toBeNull();
    const record = { expected_checkin_at: (await optionFor(open.item_id))?.expected_checkin_at };
    expect(DATE_TRIGGER_OCCURRENCE_RULES['asset.checkin_due'].fromRecord(record, '2026-12-13')?.payload).toMatchObject({ dueDate: FIRST_DUE, phase: 'due' });

    // (idx_checkouts_one_open_asset allows one open checkout per asset, so min() is only a safeguard.) A timestamp
    // with a time is projected onto the tenant-local date (Pacific/Auckland here), the way the scan does.
    await trx('tenant_settings').where({ tenant: tenantId }).update({ settings: trx.raw("COALESCE(settings, '{}'::jsonb) || '{\"timezone\":\"Pacific/Auckland\"}'::jsonb") });
    await trx('checkouts').where({ tenant: tenantId, checkout_id: checkoutId }).update({ expected_checkin_at: '2026-12-18T20:00:00Z' });
    const options = (await listWorkflowAssetOptionsAction()).filter((o) => o.asset_id === open.item_id);
    expect(options).toHaveLength(1);
    // 2026-12-18T20:00Z is 2026-12-19 09:00 in Auckland (NZDT).
    expect(options[0].expected_checkin_at).toBe('2026-12-19');
    const scanned = await assetCheckinDueSource.findOccurrences(trx, tenantId, '2026-12-01', '2026-12-31');
    expect(scanned.filter((o) => o.payload.assetId === open.item_id && o.payload.phase === 'due').map((o) => o.occursOn)).toEqual(['2026-12-19']);
  }, HOOK_TIMEOUT);
});
