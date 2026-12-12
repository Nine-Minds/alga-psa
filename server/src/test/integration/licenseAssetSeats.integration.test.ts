/**
 * Plan 2026-11-09-asset-checkout-parity — S19 Licenses tab (F049).
 *
 * Real-DB coverage for `listOpenLicenseSeatsForAssetService`, the read behind the
 * asset-detail "License seats" card: only OPEN seats whose holder is that asset are
 * returned, other holders and other assets are excluded, and a check-in removes the seat.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { tenantDb } from '@alga-psa/db';
import {
  checkInLicenseSeatService,
  checkOutLicenseSeatService,
  listOpenLicenseSeatsForAssetService,
} from '@alga-psa/assets/lib/licenses/service';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const HOOK_TIMEOUT = 180_000;
const columns: Record<string, Record<string, unknown>> = {};
let tenantId = '';
let db: Knex;

const table = (name: string) => tenantDb(db, tenantId).table(name);
const unscoped = (name: string) =>
  tenantDb(db, '__license_asset_seats_fixture__').unscoped(name, 'license asset seats integration fixture');
const hasColumn = (name: string, column: string) =>
  Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);

describe('asset-held license seats (S19 / F049)', () => {
  let clientId: string;
  let contactId: string;
  let assetAId: string;
  let assetBId: string;
  let holderAssetId: string;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'clients', 'contacts']) {
      columns[name] = await tenantDb(db, '__license_asset_seats_schema__').unscoped(name, 'schema introspection').columnInfo();
    }

    tenantId = randomUUID();
    await unscoped('tenants').insert({
      tenant: tenantId,
      ...(hasColumn('tenants', 'company_name') ? { company_name: 'License Seats PSA' } : { client_name: 'License Seats PSA' }),
      email: `lic-seats-${tenantId}@example.com`,
      ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });

    clientId = randomUUID();
    await table('clients').insert({
      tenant: tenantId,
      client_id: clientId,
      client_name: 'Acme Corp',
      ...(hasColumn('clients', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('clients', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });

    contactId = randomUUID();
    await table('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      client_id: clientId,
      full_name: 'Jane Doe',
      email: `jane.${tenantId.slice(0, 6)}@example.com`,
      ...(hasColumn('contacts', 'contact_kind') ? { contact_kind: 'person' } : {}),
      ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });

    assetAId = randomUUID();
    assetBId = randomUUID();
    holderAssetId = assetAId;
    await table('assets').insert(
      [
        [assetAId, 'Acme Workstation A'],
        [assetBId, 'Acme Workstation B'],
      ].map(([id, name]) => ({
        tenant: tenantId,
        asset_id: id,
        asset_type: 'unknown',
        client_id: clientId,
        ownership: 'client',
        asset_tag: `TAG-${String(id).slice(0, 8)}`,
        name,
        status: 'active',
      })),
    );
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (tenantId) {
      for (const name of ['checkouts', 'software_licenses', 'asset_history', 'assets', 'contacts', 'clients']) {
        await table(name).del().catch(() => undefined);
      }
      await unscoped('tenants').where({ tenant: tenantId }).del().catch(() => undefined);
    }
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('T023: lists only open license seats held by the asset, and drops a seat once checked in', async () => {
    const [license] = await table('software_licenses')
      .insert({ tenant: tenantId, name: 'Office 365', client_id: clientId, seats: 3, reassignable: true })
      .returning('*');
    const [otherLicense] = await table('software_licenses')
      .insert({ tenant: tenantId, name: 'Other Suite', client_id: clientId, seats: 1, reassignable: true })
      .returning('*');

    // Nothing held yet.
    expect(await listOpenLicenseSeatsForAssetService(db, tenantId, holderAssetId)).toEqual([]);

    const assetSeat = await checkOutLicenseSeatService(db, tenantId, license.license_id, {
      holder: { kind: 'asset', id: holderAssetId },
      checkout_note: 'Workstation seat',
    });
    // A seat held by a contact and a seat held by another asset must not show up for asset A.
    await checkOutLicenseSeatService(db, tenantId, license.license_id, { holder: { kind: 'contact', id: contactId } });
    await checkOutLicenseSeatService(db, tenantId, otherLicense.license_id, { holder: { kind: 'asset', id: assetBId } });

    const held = await listOpenLicenseSeatsForAssetService(db, tenantId, holderAssetId);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      checkout_id: assetSeat.checkout_id,
      license_id: license.license_id,
      license_name: 'Office 365',
      reassignable: true,
      expected_checkin_at: null,
    });

    const heldByB = await listOpenLicenseSeatsForAssetService(db, tenantId, assetBId);
    expect(heldByB.map((seat) => seat.license_name)).toEqual(['Other Suite']);

    await checkInLicenseSeatService(db, tenantId, license.license_id, assetSeat.checkout_id);
    expect(await listOpenLicenseSeatsForAssetService(db, tenantId, holderAssetId)).toEqual([]);
  });

  it('is tenant-scoped: another tenant never sees this tenant’s asset seats', async () => {
    expect(await listOpenLicenseSeatsForAssetService(db, randomUUID(), assetBId)).toEqual([]);
  });
});
