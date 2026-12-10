/**
 * Plan 2026-11-09-asset-checkout-parity — S2 Asset Checkout Engine (T003, T004).
 *
 * Real-DB integration coverage for `shared/models/assetCheckoutModel.ts`:
 * - T003: `checkOut` and `checkIn` across all five holder kinds (`contact`, `user`,
 *   `location`, `asset`, `client`), ledger fields, `assets` holder/contact/location/status
 *   columns, `asset_history` entries (including null actor), default vs explicit check-in
 *   status (skipping inactive `display_order: 0` deployable status), optional return
 *   location, and transactional rollback on failure.
 * - T004: refusal of second open checkout (`already_checked_out`), atomic transfer via
 *   `{ transfer: true }` preserving status, and DB-level enforcement by partial unique
 *   index `idx_checkouts_one_open_asset`.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { tenantDb } from '@alga-psa/db';
import {
  checkIn,
  checkOut,
  getOpenAssetCheckout,
  isAssetCheckoutError,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const HOOK_TIMEOUT = 180_000;
const columns: Record<string, Record<string, unknown>> = {};
const cleanupTenants = new Set<string>();

let db: Knex;

function hasColumn(name: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);
}

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function unscoped(name: string) {
  return tenantDb(db, '__asset_checkout_engine_fixture__').unscoped(
    name,
    'asset checkout engine integration fixture',
  );
}

type Fixture = {
  tenantId: string;
  actorUserId: string;
  holderUserId: string;
  clientId: string;
  otherClientId: string;
  contactId: string;
  locationAId: string;
  locationBId: string;
  otherClientLocationId: string;
  assetId: string;
  holderAssetId: string;
};

async function seedTenant(options?: {
  statuses?: Array<{
    slug: string;
    label: string;
    kind: 'deployable' | 'pending' | 'undeployable' | 'archived';
    is_active: boolean;
    display_order: number;
  }>;
}): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);

  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name')
      ? { company_name: 'Checkout Engine PSA' }
      : { client_name: 'Checkout Engine PSA' }),
    email: `checkout-${tenantId}@example.com`,
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const actorUserId = randomUUID();
  const holderUserId = randomUUID();
  for (const [id, first, last, suffix] of [
    [actorUserId, 'Alex', 'Operator', 'actor'],
    [holderUserId, 'Morgan', 'Tech', 'holder'],
  ] as const) {
    await table(tenantId, 'users').insert({
      tenant: tenantId,
      user_id: id,
      username: `co-${suffix}-${tenantId.slice(0, 8)}`,
      hashed_password: 'not-used',
      first_name: first,
      last_name: last,
      ...(hasColumn('users', 'email')
        ? { email: `co-${suffix}-${tenantId.slice(0, 8)}@example.com` }
        : {}),
      ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
      ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
      ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  const clientId = randomUUID();
  const otherClientId = randomUUID();
  for (const [id, name] of [
    [clientId, 'Acme Corp'],
    [otherClientId, 'Contoso Ltd'],
  ] as const) {
    await table(tenantId, 'clients').insert({
      tenant: tenantId,
      client_id: id,
      client_name: name,
      ...(hasColumn('clients', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('clients', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  const contactId = randomUUID();
  await table(tenantId, 'contacts').insert({
    tenant: tenantId,
    contact_name_id: contactId,
    client_id: clientId,
    full_name: 'Jane Doe',
    email: `jane.${tenantId.slice(0, 6)}@acme.example`,
    ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const makeLocation = async (client: string, name: string) => {
    const locationId = randomUUID();
    await table(tenantId, 'client_locations').insert({
      tenant: tenantId,
      location_id: locationId,
      client_id: client,
      location_name: name,
      address_line1: '100 Main St',
      city: 'Austin',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    });
    return locationId;
  };

  const locationAId = await makeLocation(clientId, 'Board Room');
  const locationBId = await makeLocation(clientId, 'IT Closet');
  const otherClientLocationId = await makeLocation(otherClientId, 'Contoso HQ');

  const assetId = randomUUID();
  const holderAssetId = randomUUID();
  await table(tenantId, 'assets').insert([
    {
      tenant: tenantId,
      asset_id: assetId,
      asset_type: 'unknown',
      client_id: clientId,
      asset_tag: `TAG-${assetId.slice(0, 8)}`,
      name: 'Docking Station',
      status: 'maintenance',
      location_id: null,
    },
    {
      tenant: tenantId,
      asset_id: holderAssetId,
      asset_type: 'unknown',
      client_id: clientId,
      asset_tag: `TAG-${holderAssetId.slice(0, 8)}`,
      name: 'Executive Laptop',
      status: 'active',
      location_id: null,
    },
  ]);

  const statuses = options?.statuses ?? [
    { slug: 'active', label: 'Active', kind: 'deployable', is_active: true, display_order: 0 },
    { slug: 'in_stock', label: 'In stock', kind: 'deployable', is_active: true, display_order: 1 },
    { slug: 'maintenance', label: 'In maintenance', kind: 'pending', is_active: true, display_order: 2 },
    { slug: 'retired', label: 'Retired', kind: 'archived', is_active: true, display_order: 4 },
  ];

  if (statuses.length > 0) {
    await table(tenantId, 'asset_statuses').insert(
      statuses.map((s) => ({
        tenant: tenantId,
        ...s,
        is_builtin: false,
      })),
    );
  }

  return {
    tenantId,
    actorUserId,
    holderUserId,
    clientId,
    otherClientId,
    contactId,
    locationAId,
    locationBId,
    otherClientLocationId,
    assetId,
    holderAssetId,
  };
}

async function cleanupTenant(tenant: string): Promise<void> {
  for (const name of [
    'checkouts',
    'asset_history',
    'assets',
    'asset_statuses',
    'client_locations',
    'contacts',
    'clients',
    'users',
  ]) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

describe('asset checkout engine (T003, T004)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'clients', 'contacts']) {
      columns[name] = await tenantDb(db, '__asset_checkout_engine_schema__')
        .unscoped(name, 'schema introspection')
        .columnInfo();
    }
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  // T003: checkOut & checkIn across every holder kind, location sync, history, status defaults
  it('T003: checks out and checks in an asset for every holder kind with ledger, columns, history, and default status', async () => {
    const fx = await seedTenant({
      statuses: [
        // Inactive display_order 0 deployable must be skipped in favor of first active deployable (in_stock).
        { slug: 'active', label: 'Active', kind: 'deployable', is_active: false, display_order: 0 },
        { slug: 'in_stock', label: 'In stock', kind: 'deployable', is_active: true, display_order: 1 },
        { slug: 'ready_bench', label: 'Ready bench', kind: 'deployable', is_active: true, display_order: 2 },
        { slug: 'maintenance', label: 'In maintenance', kind: 'pending', is_active: true, display_order: 3 },
      ],
    });

    const dueAt = '2027-01-15T17:00:00.000Z';

    const holderCases = [
      {
        kind: 'contact' as const,
        id: fx.contactId,
        expectedName: 'Jane Doe',
        expectedContactId: fx.contactId,
        expectedLocationId: null as string | null,
        actor: fx.actorUserId as string | null,
        source: 'manual' as const,
      },
      {
        kind: 'user' as const,
        id: fx.holderUserId,
        expectedName: 'Morgan Tech',
        expectedContactId: null,
        expectedLocationId: null,
        actor: null, // Verify null actor works cleanly (e.g. RMM/system checkouts)
        source: 'rmm' as const,
      },
      {
        kind: 'location' as const,
        id: fx.locationAId,
        expectedName: 'Board Room',
        expectedContactId: null,
        expectedLocationId: fx.locationAId, // F010: same-client location updates assets.location_id
        actor: fx.actorUserId,
        source: 'api' as const,
      },
      {
        kind: 'asset' as const,
        id: fx.holderAssetId,
        expectedName: 'Executive Laptop',
        expectedContactId: null,
        expectedLocationId: fx.locationAId, // Preserved from prior check-in (locationId omitted)
        actor: fx.actorUserId,
        source: 'bundle' as const,
      },
      {
        kind: 'client' as const,
        id: fx.otherClientId,
        expectedName: 'Contoso Ltd',
        expectedContactId: null,
        expectedLocationId: fx.locationAId,
        actor: fx.actorUserId,
        source: 'delivery' as const,
      },
    ];

    for (const testCase of holderCases) {
      // Reset status to maintenance before each cycle so default check-in status is clearly observable.
      await table(fx.tenantId, 'assets')
        .where({ asset_id: fx.assetId })
        .update({ status: 'maintenance' });

      const outResult = await checkOut(
        db,
        fx.tenantId,
        { kind: 'asset', id: fx.assetId },
        { kind: testCase.kind, id: testCase.id },
        {
          actorUserId: testCase.actor,
          source: testCase.source,
          note: `Issued to ${testCase.kind}`,
          expectedCheckinAt: dueAt,
        },
      );

      expect(outResult.previousCheckout).toBeNull();
      expect(outResult.checkout).toMatchObject({
        tenant: fx.tenantId,
        item_kind: 'asset',
        item_id: fx.assetId,
        quantity: 1,
        holder_kind: testCase.kind,
        holder_id: testCase.id,
        client_id: fx.clientId, // Always item's owning client, never borrower
        checked_out_by: testCase.actor,
        expected_checkin_at: dueAt,
        checked_in_at: null,
        checked_in_by: null,
        checkout_note: `Issued to ${testCase.kind}`,
        source: testCase.source,
        state: 'open',
        acceptance_state: 'not_required',
      });

      const openCheckout = await getOpenAssetCheckout(db, fx.tenantId, fx.assetId);
      expect(openCheckout?.checkout_id).toBe(outResult.checkout.checkout_id);

      const assetAfterOut = await table(fx.tenantId, 'assets')
        .where({ asset_id: fx.assetId })
        .first();
      expect(assetAfterOut.holder_kind).toBe(testCase.kind);
      expect(assetAfterOut.holder_id).toBe(testCase.id);
      expect(assetAfterOut.contact_name_id).toBe(testCase.expectedContactId);
      expect(assetAfterOut.location_id).toBe(testCase.expectedLocationId);

      const outHistoryRows = await table(fx.tenantId, 'asset_history')
        .where({ asset_id: fx.assetId, change_type: 'checked_out' });
      const outHistory = outHistoryRows.find(
        (r: any) => r.changes?.checkout_id === outResult.checkout.checkout_id,
      );
      expect(outHistory).toBeDefined();
      expect(outHistory.changed_by).toBe(testCase.actor);
      expect(outHistory.changes).toMatchObject({
        checkout_id: outResult.checkout.checkout_id,
        source: testCase.source,
        holder_kind: testCase.kind,
        holder_id: testCase.id,
        holder_name: testCase.expectedName,
        expected_checkin_at: dueAt,
        note: `Issued to ${testCase.kind}`,
      });
      if (testCase.kind === 'location') {
        expect(outHistory.changes.location_id).toBe(fx.locationAId);
      }

      // Check back in with default deployable status (skips inactive display_order 0 -> picks 'in_stock').
      const inResult = await checkIn(db, fx.tenantId, outResult.checkout.checkout_id, {
        actorUserId: testCase.actor,
        note: `Returned from ${testCase.kind}`,
      });

      expect(inResult.checkout).toMatchObject({
        checkout_id: outResult.checkout.checkout_id,
        state: 'closed',
        checked_in_by: testCase.actor,
        checkin_note: `Returned from ${testCase.kind}`,
      });
      expect(inResult.checkout.checked_in_at).not.toBeNull();
      expect(inResult.previousStatus).toBe('maintenance');
      expect(inResult.status).toBe('in_stock');

      expect(await getOpenAssetCheckout(db, fx.tenantId, fx.assetId)).toBeNull();

      const assetAfterIn = await table(fx.tenantId, 'assets')
        .where({ asset_id: fx.assetId })
        .first();
      expect(assetAfterIn.holder_kind).toBeNull();
      expect(assetAfterIn.holder_id).toBeNull();
      expect(assetAfterIn.contact_name_id).toBeNull();
      expect(assetAfterIn.status).toBe('in_stock');

      const inHistoryRows = await table(fx.tenantId, 'asset_history')
        .where({ asset_id: fx.assetId, change_type: 'checked_in' });
      const inHistory = inHistoryRows.find(
        (r: any) => r.changes?.checkout_id === outResult.checkout.checkout_id,
      );
      expect(inHistory).toBeDefined();
      expect(inHistory.changed_by).toBe(testCase.actor);
      expect(inHistory.changes).toMatchObject({
        checkout_id: outResult.checkout.checkout_id,
        holder_kind: testCase.kind,
        holder_id: testCase.id,
        holder_name: testCase.expectedName,
        previous_status: 'maintenance',
        status: 'in_stock',
        note: `Returned from ${testCase.kind}`,
      });
    }

    // F012: explicit status + explicit return locationId
    const explicitOut = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: fx.assetId },
      { kind: 'contact', id: fx.contactId },
      { actorUserId: fx.actorUserId },
    );
    const explicitIn = await checkIn(db, fx.tenantId, explicitOut.checkout, {
      actorUserId: fx.actorUserId,
      status: 'ready_bench',
      locationId: fx.locationBId,
      note: 'Returned to IT closet',
    });

    expect(explicitIn.status).toBe('ready_bench');
    expect(explicitIn.locationId).toBe(fx.locationBId);
    const assetAfterExplicit = await table(fx.tenantId, 'assets')
      .where({ asset_id: fx.assetId })
      .first();
    expect(assetAfterExplicit.status).toBe('ready_bench');
    expect(assetAfterExplicit.location_id).toBe(fx.locationBId);

    const explicitHistoryRows = await table(fx.tenantId, 'asset_history')
      .where({ asset_id: fx.assetId, change_type: 'checked_in' });
    const explicitHistory = explicitHistoryRows.find(
      (r: any) => r.changes?.checkout_id === explicitOut.checkout.checkout_id,
    );
    expect(explicitHistory).toBeDefined();
    expect(explicitHistory.changes).toMatchObject({
      status: 'ready_bench',
      location_id: fx.locationBId,
    });
  });

  // T003 rollback guarantee: a failing checkIn validation leaves zero partial mutations.
  it('T003: rolls back cleanly when validation fails inside a transaction', async () => {
    const fx = await seedTenant();
    const { checkout } = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: fx.assetId },
      { kind: 'contact', id: fx.contactId },
      { actorUserId: fx.actorUserId },
    );

    const historyBefore = await table(fx.tenantId, 'asset_history')
      .where({ asset_id: fx.assetId })
      .count<{ count: string }[]>('* as count');

    const badLocationError = await checkIn(db, fx.tenantId, checkout.checkout_id, {
      actorUserId: fx.actorUserId,
      status: 'in_stock',
      locationId: fx.otherClientLocationId,
    }).catch((err: unknown) => err);

    expect(isAssetCheckoutError(badLocationError)).toBe(true);
    expect((badLocationError as any).code).toBe('invalid_location');

    // Ledger, asset, and history must remain untouched.
    const ledgerRow = await table(fx.tenantId, 'checkouts')
      .where({ checkout_id: checkout.checkout_id })
      .first();
    expect(ledgerRow.state).toBe('open');
    expect(ledgerRow.checked_in_at).toBeNull();

    const assetRow = await table(fx.tenantId, 'assets')
      .where({ asset_id: fx.assetId })
      .first();
    expect(assetRow.holder_kind).toBe('contact');
    expect(assetRow.holder_id).toBe(fx.contactId);
    expect(assetRow.contact_name_id).toBe(fx.contactId);
    expect(assetRow.status).toBe('maintenance');

    const historyAfter = await table(fx.tenantId, 'asset_history')
      .where({ asset_id: fx.assetId })
      .count<{ count: string }[]>('* as count');
    expect(Number(historyAfter[0].count)).toBe(Number(historyBefore[0].count));

    // Also verify caller-owned transaction rollback reverts checkOut completely.
    await expect(
      db.transaction(async (trx) => {
        await checkOut(
          trx,
          fx.tenantId,
          { kind: 'asset', id: fx.holderAssetId },
          { kind: 'user', id: fx.holderUserId },
          { actorUserId: fx.actorUserId },
        );
        throw new Error('simulated downstream failure');
      }),
    ).rejects.toThrow('simulated downstream failure');

    expect(await getOpenAssetCheckout(db, fx.tenantId, fx.holderAssetId)).toBeNull();
    const rolledBackAsset = await table(fx.tenantId, 'assets')
      .where({ asset_id: fx.holderAssetId })
      .first();
    expect(rolledBackAsset.holder_kind).toBeNull();
    expect(rolledBackAsset.holder_id).toBeNull();
    const rolledBackHistory = await table(fx.tenantId, 'asset_history').where({
      asset_id: fx.holderAssetId,
    });
    expect(rolledBackHistory).toHaveLength(0);
  });

  // T004: single-open-checkout guard, atomic transfer, and partial unique index enforcement
  it('T004: refuses duplicate open checkout, transfers atomically, and enforces idx_checkouts_one_open_asset', async () => {
    const fx = await seedTenant();

    const first = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: fx.assetId },
      { kind: 'contact', id: fx.contactId },
      { actorUserId: fx.actorUserId, note: 'First stay' },
    );

    // Second open checkout without transfer is refused with already_checked_out.
    const dupErr = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: fx.assetId },
      { kind: 'user', id: fx.holderUserId },
      { actorUserId: fx.actorUserId },
    ).catch((err: unknown) => err);

    expect(isAssetCheckoutError(dupErr)).toBe(true);
    expect((dupErr as any).code).toBe('already_checked_out');

    // Original checkout and asset columns remain untouched.
    const rowsBeforeTransfer = await table(fx.tenantId, 'checkouts').where({
      item_kind: 'asset',
      item_id: fx.assetId,
    });
    expect(rowsBeforeTransfer).toHaveLength(1);
    expect(rowsBeforeTransfer[0].state).toBe('open');
    expect(rowsBeforeTransfer[0].holder_id).toBe(fx.contactId);

    // Transfer closes the prior checkout and opens the new one atomically, preserving status.
    const transfer = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: fx.assetId },
      { kind: 'user', id: fx.holderUserId },
      {
        actorUserId: fx.actorUserId,
        transfer: true,
        transferNote: 'Reassigned during refresh',
        note: 'Second stay',
      },
    );

    expect(transfer.previousCheckout).toMatchObject({
      checkout_id: first.checkout.checkout_id,
      state: 'closed',
      checked_in_by: fx.actorUserId,
      checkin_note: 'Reassigned during refresh',
    });
    expect(transfer.previousCheckout?.checked_in_at).not.toBeNull();
    expect(transfer.checkout).toMatchObject({
      item_kind: 'asset',
      item_id: fx.assetId,
      holder_kind: 'user',
      holder_id: fx.holderUserId,
      state: 'open',
      checked_in_at: null,
      checkout_note: 'Second stay',
    });

    const ledgerRows = await table(fx.tenantId, 'checkouts')
      .where({ item_kind: 'asset', item_id: fx.assetId })
      .orderBy('checked_out_at', 'asc');
    expect(ledgerRows).toHaveLength(2);
    expect(ledgerRows.filter((r: any) => r.state === 'open')).toHaveLength(1);
    expect(ledgerRows.filter((r: any) => r.state === 'closed')).toHaveLength(1);

    const assetAfterTransfer = await table(fx.tenantId, 'assets')
      .where({ asset_id: fx.assetId })
      .first();
    expect(assetAfterTransfer).toMatchObject({
      holder_kind: 'user',
      holder_id: fx.holderUserId,
      contact_name_id: null,
      status: 'maintenance', // Status preserved on transfer (NOT reset to deployable default)
    });

    const historyRows = await table(fx.tenantId, 'asset_history').where({ asset_id: fx.assetId });
    expect(historyRows).toHaveLength(3);
    const firstOutHist = historyRows.find(
      (r: any) => r.change_type === 'checked_out' && r.changes?.checkout_id === first.checkout.checkout_id,
    );
    const transferInHist = historyRows.find(
      (r: any) => r.change_type === 'checked_in' && r.changes?.checkout_id === first.checkout.checkout_id,
    );
    const transferOutHist = historyRows.find(
      (r: any) => r.change_type === 'checked_out' && r.changes?.checkout_id === transfer.checkout.checkout_id,
    );
    expect(firstOutHist).toBeDefined();
    expect(transferInHist?.changes).toMatchObject({
      checkout_id: first.checkout.checkout_id,
      transfer: true,
      note: 'Reassigned during refresh',
    });
    expect(transferOutHist?.changes).toMatchObject({
      checkout_id: transfer.checkout.checkout_id,
      transfer: true,
      previous_checkout_id: first.checkout.checkout_id,
    });

    // DB guard: raw INSERT of a duplicate open asset checkout is rejected by idx_checkouts_one_open_asset.
    await expect(
      table(fx.tenantId, 'checkouts').insert({
        tenant: fx.tenantId,
        item_kind: 'asset',
        item_id: fx.assetId,
        quantity: 1,
        holder_kind: 'client',
        holder_id: fx.clientId,
        client_id: fx.clientId,
        source: 'manual',
        state: 'open',
        acceptance_state: 'not_required',
      }),
    ).rejects.toThrow(/idx_checkouts_one_open_asset/);
  });
});
