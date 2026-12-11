/**
 * Plan 2026-11-09-asset-checkout-parity — S14 Software Licenses Checkout Engine (F044, F047, T021).
 *
 * Real-DB integration coverage for `shared/models/assetCheckoutModel.ts` license paths:
 * - Checking license seats out to `contact`, `user`, and `asset` holders (both client-owned
 *   and MSP-internal licenses).
 * - Rejecting `location` and `client` holders (`invalid_holder_kind`), plus wrong-client
 *   contact/asset, shared mailbox contact, inactive user, and non-MSP user.
 * - Enforcing seat count (N checkouts succeed, N+1th refused with `no_seats_available`)
 *   and serializing concurrent checkouts of the last seat so only one winner succeeds.
 * - Reassignable license check-in closes the ledger row and frees the seat for reuse.
 * - Non-reassignable license check-in is refused with `license_not_reassignable`, leaving
 *   the ledger row open and the seat consumed.
 * - Failing fast (`missing_default_company`) when checking out an MSP-internal license in a
 *   tenant with no active default company.
 * - Never modifying `assets` or writing `asset_history`.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { tenantDb } from '@alga-psa/db';
import {
  checkIn,
  checkOut,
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
  return tenantDb(db, '__license_checkout_engine_fixture__').unscoped(
    name,
    'license checkout engine integration fixture',
  );
}

type Fixture = {
  tenantId: string;
  actorUserId: string;
  holderUserId: string;
  inactiveUserId: string;
  portalUserId: string;
  mspClientId: string;
  clientId: string;
  otherClientId: string;
  contactId: string;
  contact2Id: string;
  otherClientContactId: string;
  sharedMailboxContactId: string;
  locationId: string;
  clientAssetId: string;
  otherClientAssetId: string;
  mspAssetId: string;
};

async function seedTenant(options?: { withDefaultCompany?: boolean }): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);

  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name')
      ? { company_name: 'License Engine PSA' }
      : { client_name: 'License Engine PSA' }),
    email: `lic-co-${tenantId}@example.com`,
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const actorUserId = randomUUID();
  const holderUserId = randomUUID();
  const inactiveUserId = randomUUID();
  const portalUserId = randomUUID();

  for (const [id, first, last, suffix, userType, isInactive] of [
    [actorUserId, 'Alex', 'Operator', 'actor', 'internal', false],
    [holderUserId, 'Morgan', 'Tech', 'holder', 'internal', false],
    [inactiveUserId, 'Former', 'Staff', 'inactive', 'internal', true],
    [portalUserId, 'Portal', 'User', 'portal', 'client', false],
  ] as const) {
    await table(tenantId, 'users').insert({
      tenant: tenantId,
      user_id: id,
      username: `lc-${suffix}-${tenantId.slice(0, 8)}`,
      hashed_password: 'not-used',
      first_name: first,
      last_name: last,
      ...(hasColumn('users', 'email')
        ? { email: `lc-${suffix}-${tenantId.slice(0, 8)}@example.com` }
        : {}),
      ...(hasColumn('users', 'user_type') ? { user_type: userType } : {}),
      ...(hasColumn('users', 'is_inactive') ? { is_inactive: isInactive } : {}),
      ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  const mspClientId = randomUUID();
  const clientId = randomUUID();
  const otherClientId = randomUUID();
  for (const [id, name] of [
    [mspClientId, 'MSP Own Company'],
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

  if (options?.withDefaultCompany !== false) {
    await table(tenantId, 'tenant_companies').insert({
      tenant: tenantId,
      client_id: mspClientId,
      is_default: true,
    });
  }

  const contactId = randomUUID();
  const contact2Id = randomUUID();
  const otherClientContactId = randomUUID();
  const sharedMailboxContactId = randomUUID();

  for (const [id, cid, fullName, kind, slug] of [
    [contactId, clientId, 'Jane Doe', 'person', 'jane'],
    [contact2Id, clientId, 'John Smith', 'person', 'john'],
    [otherClientContactId, otherClientId, 'Other Contact', 'person', 'other'],
    [sharedMailboxContactId, clientId, 'Support Inbox', 'shared_mailbox', 'support'],
  ] as const) {
    await table(tenantId, 'contacts').insert({
      tenant: tenantId,
      contact_name_id: id,
      client_id: cid,
      full_name: fullName,
      email: `${slug}.${tenantId.slice(0, 6)}@example.com`,
      ...(hasColumn('contacts', 'contact_kind') ? { contact_kind: kind } : {}),
      ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  const locationId = randomUUID();
  await table(tenantId, 'client_locations').insert({
    tenant: tenantId,
    location_id: locationId,
    client_id: clientId,
    location_name: 'HQ',
    address_line1: '100 Main St',
    city: 'Austin',
    country_code: 'US',
    country_name: 'United States',
    is_active: true,
  });

  const clientAssetId = randomUUID();
  const otherClientAssetId = randomUUID();
  const mspAssetId = randomUUID();
  await table(tenantId, 'assets').insert([
    {
      tenant: tenantId,
      asset_id: clientAssetId,
      asset_type: 'unknown',
      client_id: clientId,
      ownership: 'client',
      asset_tag: `TAG-${clientAssetId.slice(0, 8)}`,
      name: 'Acme Workstation',
      status: 'active',
    },
    {
      tenant: tenantId,
      asset_id: otherClientAssetId,
      asset_type: 'unknown',
      client_id: otherClientId,
      ownership: 'client',
      asset_tag: `TAG-${otherClientAssetId.slice(0, 8)}`,
      name: 'Contoso Workstation',
      status: 'active',
    },
    {
      tenant: tenantId,
      asset_id: mspAssetId,
      asset_type: 'unknown',
      client_id: mspClientId,
      ownership: 'msp',
      asset_tag: `TAG-${mspAssetId.slice(0, 8)}`,
      name: 'MSP Internal Laptop',
      status: 'active',
    },
  ]);

  return {
    tenantId,
    actorUserId,
    holderUserId,
    inactiveUserId,
    portalUserId,
    mspClientId,
    clientId,
    otherClientId,
    contactId,
    contact2Id,
    otherClientContactId,
    sharedMailboxContactId,
    locationId,
    clientAssetId,
    otherClientAssetId,
    mspAssetId,
  };
}

async function cleanupTenant(tenant: string): Promise<void> {
  for (const name of [
    'checkouts',
    'software_licenses',
    'asset_history',
    'assets',
    'client_locations',
    'contacts',
    'tenant_companies',
    'clients',
    'users',
  ]) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  const err = await promise.catch((caught: unknown) => caught);
  expect(isAssetCheckoutError(err)).toBe(true);
  expect((err as { code?: string }).code).toBe(code);
}

describe('license checkout engine (F044, F047, T021)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'clients', 'contacts']) {
      columns[name] = await tenantDb(db, '__license_checkout_engine_schema__')
        .unscoped(name, 'schema introspection')
        .columnInfo();
    }
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('T021: checks license seats out to contact, user, and asset holders, enforces seat count, and frees seats on check-in', async () => {
    const fx = await seedTenant();

    const [license] = await table(fx.tenantId, 'software_licenses')
      .insert({
        tenant: fx.tenantId,
        name: 'Adobe Creative Cloud',
        client_id: fx.clientId,
        seats: 3,
        reassignable: true,
      })
      .returning('*');

    const dueAt = '2027-06-01T12:00:00.000Z';

    // 1. Contact holder
    const seat1 = await checkOut(
      db,
      fx.tenantId,
      { kind: 'license', id: license.license_id },
      { kind: 'contact', id: fx.contactId },
      { actorUserId: fx.actorUserId, note: 'Design seat', expectedCheckinAt: dueAt, source: 'manual' },
    );
    expect(seat1.previousCheckout).toBeNull();
    expect(seat1.checkout).toMatchObject({
      tenant: fx.tenantId,
      item_kind: 'license',
      item_id: license.license_id,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: fx.contactId,
      client_id: fx.clientId,
      checked_out_by: fx.actorUserId,
      expected_checkin_at: dueAt,
      checkout_note: 'Design seat',
      source: 'manual',
      state: 'open',
      acceptance_state: 'not_required',
    });

    // 2. MSP User holder
    const seat2 = await checkOut(
      db,
      fx.tenantId,
      { kind: 'license', id: license.license_id },
      { kind: 'user', id: fx.holderUserId },
      { actorUserId: fx.actorUserId, source: 'api' },
    );
    expect(seat2.checkout).toMatchObject({
      item_kind: 'license',
      item_id: license.license_id,
      holder_kind: 'user',
      holder_id: fx.holderUserId,
      client_id: fx.clientId,
      state: 'open',
    });

    // 3. Asset holder (same client)
    const seat3 = await checkOut(
      db,
      fx.tenantId,
      { kind: 'license', id: license.license_id },
      { kind: 'asset', id: fx.clientAssetId },
      { actorUserId: fx.actorUserId },
    );
    expect(seat3.checkout).toMatchObject({
      item_kind: 'license',
      item_id: license.license_id,
      holder_kind: 'asset',
      holder_id: fx.clientAssetId,
      client_id: fx.clientId,
      state: 'open',
    });

    // Must not touch assets or asset_history
    const assetRow = await table(fx.tenantId, 'assets')
      .where({ asset_id: fx.clientAssetId })
      .first();
    expect(assetRow.holder_kind).toBeNull();
    expect(assetRow.holder_id).toBeNull();
    const historyRows = await table(fx.tenantId, 'asset_history').select('*');
    expect(historyRows).toHaveLength(0);

    // 4th seat exceeds capacity (3/3 used)
    await expectErrorCode(
      checkOut(
        db,
        fx.tenantId,
        { kind: 'license', id: license.license_id },
        { kind: 'contact', id: fx.contact2Id },
      ),
      'no_seats_available',
    );

    // Reassignable license check-in closes the checkout and frees the seat
    const checkedIn = await checkIn(db, fx.tenantId, seat1.checkout.checkout_id, {
      actorUserId: fx.actorUserId,
      note: 'User left team',
    });
    expect(checkedIn).toMatchObject({
      status: null,
      previousStatus: null,
      locationId: null,
      previousLocationId: null,
    });
    expect(checkedIn.checkout).toMatchObject({
      checkout_id: seat1.checkout.checkout_id,
      state: 'closed',
      checked_in_by: fx.actorUserId,
      checkin_note: 'User left team',
    });
    expect(checkedIn.checkout.checked_in_at).not.toBeNull();

    // Seat can now be checked out to another contact
    const seat4 = await checkOut(
      db,
      fx.tenantId,
      { kind: 'license', id: license.license_id },
      { kind: 'contact', id: fx.contact2Id },
    );
    expect(seat4.checkout.state).toBe('open');
    expect(seat4.checkout.holder_id).toBe(fx.contact2Id);
  });

  it('T021: enforces holder restrictions, ownership rules (client vs MSP-internal), and missing default company', async () => {
    const fx = await seedTenant();

    const [clientLicense] = await table(fx.tenantId, 'software_licenses')
      .insert({
        tenant: fx.tenantId,
        name: 'Client-Scoped License',
        client_id: fx.clientId,
        seats: 5,
      })
      .returning('*');

    const [mspLicense] = await table(fx.tenantId, 'software_licenses')
      .insert({
        tenant: fx.tenantId,
        name: 'MSP-Internal License',
        client_id: null,
        seats: 5,
      })
      .returning('*');

    // Location and client holders are disallowed for all licenses
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: clientLicense.license_id }, { kind: 'location', id: fx.locationId }),
      'invalid_holder_kind',
    );
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: clientLicense.license_id }, { kind: 'client', id: fx.clientId }),
      'invalid_holder_kind',
    );
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: mspLicense.license_id }, { kind: 'location', id: fx.locationId }),
      'invalid_holder_kind',
    );
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: mspLicense.license_id }, { kind: 'client', id: fx.otherClientId }),
      'invalid_holder_kind',
    );

    // Client-owned license rejects wrong-client contact/asset, shared mailbox, inactive/non-MSP users
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: clientLicense.license_id }, { kind: 'contact', id: fx.otherClientContactId }),
      'holder_client_mismatch',
    );
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: clientLicense.license_id }, { kind: 'asset', id: fx.otherClientAssetId }),
      'holder_client_mismatch',
    );
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: clientLicense.license_id }, { kind: 'contact', id: fx.sharedMailboxContactId }),
      'shared_mailbox_contact',
    );
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: clientLicense.license_id }, { kind: 'user', id: fx.inactiveUserId }),
      'inactive_user',
    );
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: clientLicense.license_id }, { kind: 'user', id: fx.portalUserId }),
      'non_msp_user',
    );

    // MSP-internal license uses default company as checkout.client_id, allows any client's contact,
    // allows active MSP user, allows default-company asset, rejects other-client asset and shared mailbox
    const mspToAnyContact = await checkOut(
      db,
      fx.tenantId,
      { kind: 'license', id: mspLicense.license_id },
      { kind: 'contact', id: fx.otherClientContactId },
    );
    expect(mspToAnyContact.checkout.client_id).toBe(fx.mspClientId);

    const mspToUser = await checkOut(
      db,
      fx.tenantId,
      { kind: 'license', id: mspLicense.license_id },
      { kind: 'user', id: fx.holderUserId },
    );
    expect(mspToUser.checkout.client_id).toBe(fx.mspClientId);

    const mspToAsset = await checkOut(
      db,
      fx.tenantId,
      { kind: 'license', id: mspLicense.license_id },
      { kind: 'asset', id: fx.mspAssetId },
    );
    expect(mspToAsset.checkout.client_id).toBe(fx.mspClientId);

    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: mspLicense.license_id }, { kind: 'asset', id: fx.otherClientAssetId }),
      'holder_client_mismatch',
    );
    await expectErrorCode(
      checkOut(db, fx.tenantId, { kind: 'license', id: mspLicense.license_id }, { kind: 'contact', id: fx.sharedMailboxContactId }),
      'shared_mailbox_contact',
    );

    // Tenant with no default company fails fast for MSP-internal license
    const fxNoDefault = await seedTenant({ withDefaultCompany: false });
    const [orphanMspLicense] = await table(fxNoDefault.tenantId, 'software_licenses')
      .insert({
        tenant: fxNoDefault.tenantId,
        name: 'No Default Company License',
        client_id: null,
        seats: 2,
      })
      .returning('*');

    await expectErrorCode(
      checkOut(
        db,
        fxNoDefault.tenantId,
        { kind: 'license', id: orphanMspLicense.license_id },
        { kind: 'user', id: fxNoDefault.holderUserId },
      ),
      'missing_default_company',
    );
  });

  it('T021: refuses check-in for non-reassignable licenses, keeping the ledger row open and seat consumed', async () => {
    const fx = await seedTenant();

    const [license] = await table(fx.tenantId, 'software_licenses')
      .insert({
        tenant: fx.tenantId,
        name: 'OEM Device License',
        client_id: fx.clientId,
        seats: 1,
        reassignable: false,
      })
      .returning('*');

    const { checkout } = await checkOut(
      db,
      fx.tenantId,
      { kind: 'license', id: license.license_id },
      { kind: 'asset', id: fx.clientAssetId },
      { actorUserId: fx.actorUserId },
    );

    await expectErrorCode(
      checkIn(db, fx.tenantId, checkout.checkout_id, { actorUserId: fx.actorUserId }),
      'license_not_reassignable',
    );

    // Ledger row remains open and seat remains consumed
    const row = await table(fx.tenantId, 'checkouts')
      .where({ checkout_id: checkout.checkout_id })
      .first();
    expect(row.state).toBe('open');
    expect(row.checked_in_at).toBeNull();

    await expectErrorCode(
      checkOut(
        db,
        fx.tenantId,
        { kind: 'license', id: license.license_id },
        { kind: 'contact', id: fx.contactId },
      ),
      'no_seats_available',
    );
  });

  it('T021: serializes concurrent checkouts of the last seat so only one winner succeeds', async () => {
    const fx = await seedTenant();

    const [license] = await table(fx.tenantId, 'software_licenses')
      .insert({
        tenant: fx.tenantId,
        name: 'Single-Seat CAD License',
        client_id: fx.clientId,
        seats: 1,
        reassignable: true,
      })
      .returning('*');

    const attempts = await Promise.allSettled([
      checkOut(db, fx.tenantId, { kind: 'license', id: license.license_id }, { kind: 'contact', id: fx.contactId }),
      checkOut(db, fx.tenantId, { kind: 'license', id: license.license_id }, { kind: 'contact', id: fx.contact2Id }),
      checkOut(db, fx.tenantId, { kind: 'license', id: license.license_id }, { kind: 'user', id: fx.holderUserId }),
      checkOut(db, fx.tenantId, { kind: 'license', id: license.license_id }, { kind: 'asset', id: fx.clientAssetId }),
    ]);

    const fulfilled = attempts.filter((r) => r.status === 'fulfilled');
    const rejected = attempts.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      expect(isAssetCheckoutError(r.reason)).toBe(true);
      expect((r.reason as { code?: string }).code).toBe('no_seats_available');
    }

    const openRows = await table(fx.tenantId, 'checkouts')
      .where({ item_kind: 'license', item_id: license.license_id })
      .whereNull('checked_in_at')
      .select('*');
    expect(openRows).toHaveLength(1);
  });
});
