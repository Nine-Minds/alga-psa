/**
 * Plan 2026-11-09-asset-checkout-parity — S2/S3 Asset Checkout Engine (T003, T004, T006, F008).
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
 * - T006: effective-contact chain resolution and propagation (`cable -> dock -> laptop -> contact`)
 *   across both checkout orders, transfer to another contact, transfer to a location, check-in
 *   (preserving child open checkouts), and real-DB portal visibility via `applyAssetVisibilityFilter`.
 * - F008 DB checks: real Postgres schema/constraint verification for client-owned vs MSP-owned
 *   ownership rules, shared mailbox rejection, inactive/non-MSP users, inactive location,
 *   self-holder, and 2-node/3-node asset cycles.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { applyAssetVisibilityFilter } from '@alga-psa/authorization/portal/visibility';
import { tenantDb } from '@alga-psa/db';
import {
  checkIn,
  checkOut,
  getOpenAssetCheckout,
  isAssetCheckoutError,
  resolveEffectiveContact,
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

describe('asset checkout engine (T003, T004, T006, F008)', () => {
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
        id: fx.clientId,
        expectedName: 'Acme Corp',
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

  // T006: effective-contact chain resolution, propagation on checkout/transfer/check-in, and portal visibility
  it('T006: propagates effective contact across 3-hop asset chains, clears on check-in or transfer to location, and aligns portal visibility', async () => {
    const fx = await seedTenant();

    // Seed a second contact for the same client (for peer visibility + transfer checks) and a 3rd asset (cable).
    const peerContactId = randomUUID();
    await table(fx.tenantId, 'contacts').insert({
      tenant: fx.tenantId,
      contact_name_id: peerContactId,
      client_id: fx.clientId,
      full_name: 'Sam Peer',
      email: `sam.${fx.tenantId.slice(0, 6)}@acme.example`,
      ...(hasColumn('contacts', 'contact_kind') ? { contact_kind: 'person' } : {}),
      ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });

    const laptopId = fx.holderAssetId;
    const dockId = fx.assetId;
    const cableId = randomUUID();
    await table(fx.tenantId, 'assets').insert({
      tenant: fx.tenantId,
      asset_id: cableId,
      asset_type: 'unknown',
      client_id: fx.clientId,
      asset_tag: `TAG-${cableId.slice(0, 8)}`,
      name: 'Thunderbolt Cable',
      status: 'active',
      location_id: null,
    });

    const getContactIds = async () => {
      const rows = await table(fx.tenantId, 'assets')
        .whereIn('asset_id', [laptopId, dockId, cableId])
        .select<{ asset_id: string; contact_name_id: string | null }[]>('asset_id', 'contact_name_id');
      return Object.fromEntries(rows.map((r) => [r.asset_id, r.contact_name_id]));
    };

    const getVisibleAssetIdsForContact = async (contactId: string): Promise<string[]> => {
      const query = applyAssetVisibilityFilter(
        table(fx.tenantId, 'assets').select('assets.asset_id'),
        {
          clientId: fx.clientId,
          contactId,
          effectiveAssetScope: 'contact',
        },
        {
          contactColumn: 'assets.contact_name_id',
          clientColumn: 'assets.client_id',
        },
      );
      const rows = (await query) as Array<{ asset_id: string }>;
      return rows.map((r) => r.asset_id).sort();
    };

    // Order 1: dock -> laptop and cable -> dock BEFORE laptop -> contact
    await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: dockId },
      { kind: 'asset', id: laptopId },
      { actorUserId: fx.actorUserId },
    );
    await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: cableId },
      { kind: 'asset', id: dockId },
      { actorUserId: fx.actorUserId },
    );
    expect(await getContactIds()).toEqual({
      [laptopId]: null,
      [dockId]: null,
      [cableId]: null,
    });

    // Now check laptop out to primary contact -> propagates down to dock and cable
    const laptopToJane = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: laptopId },
      { kind: 'contact', id: fx.contactId },
      { actorUserId: fx.actorUserId },
    );
    expect(await getContactIds()).toEqual({
      [laptopId]: fx.contactId,
      [dockId]: fx.contactId,
      [cableId]: fx.contactId,
    });
    expect(await resolveEffectiveContact(db, fx.tenantId, laptopId)).toBe(fx.contactId);
    expect(await resolveEffectiveContact(db, fx.tenantId, dockId)).toBe(fx.contactId);
    expect(await resolveEffectiveContact(db, fx.tenantId, cableId)).toBe(fx.contactId);

    // Portal visibility: holding contact sees all 3 assets; peer contact of the same client sees none.
    const expectedAllThree = [laptopId, dockId, cableId].sort();
    expect(await getVisibleAssetIdsForContact(fx.contactId)).toEqual(expectedAllThree);
    expect(await getVisibleAssetIdsForContact(peerContactId)).toEqual([]);

    // Transfer laptop to peer contact -> updates contact_name_id across the entire chain and flips visibility
    const laptopToPeer = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: laptopId },
      { kind: 'contact', id: peerContactId },
      { actorUserId: fx.actorUserId, transfer: true, transferNote: 'Reassigned to peer' },
    );
    expect(laptopToPeer.previousCheckout?.checkout_id).toBe(laptopToJane.checkout.checkout_id);
    expect(await getContactIds()).toEqual({
      [laptopId]: peerContactId,
      [dockId]: peerContactId,
      [cableId]: peerContactId,
    });
    expect(await getVisibleAssetIdsForContact(peerContactId)).toEqual(expectedAllThree);
    expect(await getVisibleAssetIdsForContact(fx.contactId)).toEqual([]);

    // Transfer laptop to a location -> clears contact_name_id on all 3, hides from portal, preserves child checkouts
    const laptopToLocation = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: laptopId },
      { kind: 'location', id: fx.locationAId },
      { actorUserId: fx.actorUserId, transfer: true },
    );
    expect(await getContactIds()).toEqual({
      [laptopId]: null,
      [dockId]: null,
      [cableId]: null,
    });
    expect(await getVisibleAssetIdsForContact(peerContactId)).toEqual([]);
    expect((await getOpenAssetCheckout(db, fx.tenantId, dockId))?.holder_id).toBe(laptopId);
    expect((await getOpenAssetCheckout(db, fx.tenantId, cableId))?.holder_id).toBe(dockId);

    // Transfer laptop back to primary contact, then check laptop IN with a return location ->
    // clears contact_name_id on all 3, hides from portal, leaves dock and cable open asset-holder checkouts intact.
    const laptopBackToJane = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: laptopId },
      { kind: 'contact', id: fx.contactId },
      { actorUserId: fx.actorUserId, transfer: true },
    );
    expect(laptopBackToJane.previousCheckout?.checkout_id).toBe(laptopToLocation.checkout.checkout_id);
    expect(await getVisibleAssetIdsForContact(fx.contactId)).toEqual(expectedAllThree);

    await checkIn(db, fx.tenantId, laptopBackToJane.checkout.checkout_id, {
      actorUserId: fx.actorUserId,
      locationId: fx.locationBId,
      note: 'Returned to IT closet',
    });
    expect(await getContactIds()).toEqual({
      [laptopId]: null,
      [dockId]: null,
      [cableId]: null,
    });
    expect(await getVisibleAssetIdsForContact(fx.contactId)).toEqual([]);
    expect((await getOpenAssetCheckout(db, fx.tenantId, dockId))?.state).toBe('open');
    expect((await getOpenAssetCheckout(db, fx.tenantId, cableId))?.state).toBe('open');
    const dockAfterIn = await table(fx.tenantId, 'assets').where({ asset_id: dockId }).first();
    const cableAfterIn = await table(fx.tenantId, 'assets').where({ asset_id: cableId }).first();
    expect(dockAfterIn).toMatchObject({ holder_kind: 'asset', holder_id: laptopId, contact_name_id: null });
    expect(cableAfterIn).toMatchObject({ holder_kind: 'asset', holder_id: dockId, contact_name_id: null });

    // Order 2: check out a fresh laptop2 -> contact FIRST, then attach fresh dock2 -> laptop2
    const laptop2Id = randomUUID();
    const dock2Id = randomUUID();
    await table(fx.tenantId, 'assets').insert([
      {
        tenant: fx.tenantId,
        asset_id: laptop2Id,
        asset_type: 'unknown',
        client_id: fx.clientId,
        asset_tag: `TAG-${laptop2Id.slice(0, 8)}`,
        name: 'Laptop Two',
        status: 'active',
        location_id: null,
      },
      {
        tenant: fx.tenantId,
        asset_id: dock2Id,
        asset_type: 'unknown',
        client_id: fx.clientId,
        asset_tag: `TAG-${dock2Id.slice(0, 8)}`,
        name: 'Dock Two',
        status: 'active',
        location_id: null,
      },
    ]);

    await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: laptop2Id },
      { kind: 'contact', id: fx.contactId },
      { actorUserId: fx.actorUserId },
    );
    await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: dock2Id },
      { kind: 'asset', id: laptop2Id },
      { actorUserId: fx.actorUserId },
    );

    const dock2Row = await table(fx.tenantId, 'assets').where({ asset_id: dock2Id }).first();
    expect(dock2Row.contact_name_id).toBe(fx.contactId);
    expect(await resolveEffectiveContact(db, fx.tenantId, dock2Id)).toBe(fx.contactId);
    expect(await getVisibleAssetIdsForContact(fx.contactId)).toEqual([laptop2Id, dock2Id].sort());
  });

  // Real-DB verification of F008 holder validation rules against Postgres schema & constraints
  it('F008: enforces ownership, shared mailbox, user type/activity, location activity, and asset cycle rules against Postgres', async () => {
    const fx = await seedTenant();

    const otherClientContactId = randomUUID();
    const sharedMailboxContactId = randomUUID();
    await table(fx.tenantId, 'contacts').insert([
      {
        tenant: fx.tenantId,
        contact_name_id: otherClientContactId,
        client_id: fx.otherClientId,
        full_name: 'Contoso Contact',
        email: `contoso.${fx.tenantId.slice(0, 6)}@contoso.example`,
        contact_kind: 'person',
        ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
        ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
      },
      {
        tenant: fx.tenantId,
        contact_name_id: sharedMailboxContactId,
        client_id: fx.clientId,
        full_name: 'Acme Support Mailbox',
        email: `support.${fx.tenantId.slice(0, 6)}@acme.example`,
        contact_kind: 'shared_mailbox',
        ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
        ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
      },
    ]);

    const { rows: userTypeCheckRows } = await db.raw<{ rows: Array<{ def: string }> }>(
      `SELECT pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conrelid = 'users'::regclass AND conname = 'users_user_type_check'`,
    );
    const schemaAllowsServiceUserType = (userTypeCheckRows[0]?.def ?? '').includes("'service'");

    const inactiveUserId = randomUUID();
    const clientPortalUserId = randomUUID();
    const serviceUserId = randomUUID();
    const extraUsers: Array<readonly [string, 'internal' | 'client' | 'service', boolean, string]> = [
      [inactiveUserId, 'internal', true, 'inactive'],
      [clientPortalUserId, 'client', false, 'portal'],
      ...(schemaAllowsServiceUserType
        ? ([[serviceUserId, 'service', false, 'svc']] as const)
        : []),
    ];
    for (const [id, userType, isInactive, suffix] of extraUsers) {
      await table(fx.tenantId, 'users').insert({
        tenant: fx.tenantId,
        user_id: id,
        username: `f008-${suffix}-${fx.tenantId.slice(0, 8)}`,
        hashed_password: 'not-used',
        first_name: 'Test',
        last_name: suffix,
        ...(hasColumn('users', 'email')
          ? { email: `f008-${suffix}-${fx.tenantId.slice(0, 8)}@example.com` }
          : {}),
        user_type: userType,
        is_inactive: isInactive,
        ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
        ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
      });
    }

    const inactiveLocationId = randomUUID();
    await table(fx.tenantId, 'client_locations').insert({
      tenant: fx.tenantId,
      location_id: inactiveLocationId,
      client_id: fx.clientId,
      location_name: 'Decommissioned Site',
      address_line1: '99 Old Rd',
      city: 'Austin',
      country_code: 'US',
      country_name: 'United States',
      is_active: false,
    });

    const mspLoanerId = randomUUID();
    const otherClientAssetId = randomUUID();
    const thirdSameClientAssetId = randomUUID();
    await table(fx.tenantId, 'assets').insert([
      {
        tenant: fx.tenantId,
        asset_id: mspLoanerId,
        asset_type: 'unknown',
        client_id: fx.clientId,
        ownership: 'msp',
        asset_tag: `TAG-${mspLoanerId.slice(0, 8)}`,
        name: 'MSP Loaner Pool #1',
        status: 'active',
        location_id: fx.locationAId,
      },
      {
        tenant: fx.tenantId,
        asset_id: otherClientAssetId,
        asset_type: 'unknown',
        client_id: fx.otherClientId,
        ownership: 'client',
        asset_tag: `TAG-${otherClientAssetId.slice(0, 8)}`,
        name: 'Contoso Laptop',
        status: 'active',
        location_id: null,
      },
      {
        tenant: fx.tenantId,
        asset_id: thirdSameClientAssetId,
        asset_type: 'unknown',
        client_id: fx.clientId,
        ownership: 'client',
        asset_tag: `TAG-${thirdSameClientAssetId.slice(0, 8)}`,
        name: 'Acme Monitor',
        status: 'active',
        location_id: null,
      },
    ]);

    const expectCode = async (promise: Promise<unknown>, expectedCode: string) => {
      const err = await promise.catch((caught: unknown) => caught);
      expect(isAssetCheckoutError(err)).toBe(true);
      expect((err as any).code).toBe(expectedCode);
    };

    // Client-owned asset rejects cross-client contact, location, client, and asset holders
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'contact', id: otherClientContactId }),
      'holder_client_mismatch',
    );
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'location', id: fx.otherClientLocationId }),
      'holder_client_mismatch',
    );
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'client', id: fx.otherClientId }),
      'holder_client_mismatch',
    );
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'asset', id: otherClientAssetId }),
      'holder_client_mismatch',
    );

    // Shared mailbox, inactive/non-MSP users, inactive location
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'contact', id: sharedMailboxContactId }),
      'shared_mailbox_contact',
    );
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: mspLoanerId }, { kind: 'contact', id: sharedMailboxContactId }),
      'shared_mailbox_contact',
    );
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'user', id: inactiveUserId }),
      'inactive_user',
    );
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'user', id: clientPortalUserId }),
      'non_msp_user',
    );
    if (schemaAllowsServiceUserType) {
      await expectCode(
        checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'user', id: serviceUserId }),
        'non_msp_user',
      );
    }
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'location', id: inactiveLocationId }),
      'inactive_location',
    );

    // MSP-owned asset accepts cross-client contact, active location, and client; preserves client_id & location_id
    const mspToContact = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: mspLoanerId },
      { kind: 'contact', id: otherClientContactId },
      { actorUserId: fx.actorUserId },
    );
    expect(mspToContact.checkout.client_id).toBe(fx.clientId);
    const loanerAfterContact = await table(fx.tenantId, 'assets').where({ asset_id: mspLoanerId }).first();
    expect(loanerAfterContact).toMatchObject({
      client_id: fx.clientId,
      holder_kind: 'contact',
      holder_id: otherClientContactId,
      contact_name_id: otherClientContactId,
      location_id: fx.locationAId,
    });

    await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: mspLoanerId },
      { kind: 'location', id: fx.otherClientLocationId },
      { actorUserId: fx.actorUserId, transfer: true },
    );
    const loanerAfterOtherLoc = await table(fx.tenantId, 'assets').where({ asset_id: mspLoanerId }).first();
    expect(loanerAfterOtherLoc).toMatchObject({
      client_id: fx.clientId,
      holder_kind: 'location',
      holder_id: fx.otherClientLocationId,
      contact_name_id: null,
      location_id: fx.locationAId, // Cross-client location does NOT overwrite assets.location_id
    });

    await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: mspLoanerId },
      { kind: 'client', id: fx.otherClientId },
      { actorUserId: fx.actorUserId, transfer: true },
    );
    const loanerAfterOtherClient = await table(fx.tenantId, 'assets').where({ asset_id: mspLoanerId }).first();
    expect(loanerAfterOtherClient).toMatchObject({
      client_id: fx.clientId,
      holder_kind: 'client',
      holder_id: fx.otherClientId,
      contact_name_id: null,
    });

    // MSP-owned asset still rejects cross-client asset holder
    await expectCode(
      checkOut(
        db,
        fx.tenantId,
        { kind: 'asset', id: mspLoanerId },
        { kind: 'asset', id: otherClientAssetId },
        { transfer: true },
      ),
      'holder_client_mismatch',
    );

    // Self-holder, 2-node cycle, and 3-node cycle
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'asset', id: fx.assetId }),
      'self_holder',
    );
    await checkOut(db, fx.tenantId, { kind: 'asset', id: fx.assetId }, { kind: 'asset', id: fx.holderAssetId });
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: fx.holderAssetId }, { kind: 'asset', id: fx.assetId }),
      'asset_holder_cycle',
    );
    await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: fx.holderAssetId },
      { kind: 'asset', id: thirdSameClientAssetId },
    );
    await expectCode(
      checkOut(db, fx.tenantId, { kind: 'asset', id: thirdSameClientAssetId }, { kind: 'asset', id: fx.assetId }),
      'asset_holder_cycle',
    );
  });
});
