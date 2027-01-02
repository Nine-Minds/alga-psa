/**
 * Real PostgreSQL DB integration tests for RMM strong-key asset auto-matching.
 *
 * Verifies SQL syntax, `::text` casts between `assets.asset_id` (uuid) and
 * `tenant_external_entity_mappings.alga_entity_id` (varchar), Citus-safe tenant
 * scoping, `FOR UPDATE` locking, `asset_statuses` (`kind = 'archived'`),
 * `asset_custody` + append-only `asset_custody_events` preservation, and
 * end-to-end `ingestNormalizedRmmDeviceSnapshot` auto-match + second-sync
 * resolution against live PostgreSQL.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { getAdminConnection } from '@alga-psa/db/admin';
import { withTransaction } from '@alga-psa/db';
import { findStrongKeyAssetMatch } from '@alga-psa/shared/rmm/strongKeyAssetMatcher';
import { ingestNormalizedRmmDeviceSnapshot } from '@alga-psa/shared/rmm/sharedAssetIngestionService';

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();

let db: Knex;
let admin: Knex;
let clientA1: string;
let clientA2: string;
let clientB1: string;
let userA: string;
let locationA: string;
let integrationA: string;

async function insertAsset(args: {
  tenant: string;
  clientId: string | null;
  name: string;
  status?: string;
  assetType?: string;
  serialNumber?: string | null;
  assetTag?: string;
  assetTagNormalized?: string | null;
  assetTagManaged?: boolean;
  location?: string;
  manufacturer?: string | null;
  model?: string | null;
  warrantyEndDate?: string | null;
  rmmProvider?: string | null;
  rmmDeviceId?: string | null;
  rmmOrganizationId?: string | null;
}): Promise<string> {
  const assetId = randomUUID();
  const tag = args.assetTag ?? `TAG-${assetId.slice(0, 8).toUpperCase()}`;
  const managed = args.assetTagManaged ?? true;
  const normalizedTag = args.assetTagNormalized !== undefined ? args.assetTagNormalized : tag.trim().toUpperCase();
  if (managed && normalizedTag) {
    await admin('asset_tag_claims')
      .insert({
        tenant: args.tenant,
        normalized_tag: normalizedTag,
        asset_tag: tag,
        owner_kind: 'asset',
        owner_id: assetId,
        reservation_id: null,
      })
      .onConflict(['tenant', 'normalized_tag'])
      .ignore();
  }
  await admin('assets').insert({
    tenant: args.tenant,
    asset_id: assetId,
    client_id: args.clientId,
    asset_type: args.assetType ?? 'workstation',
    name: args.name,
    status: args.status ?? 'active',
    ownership: 'client',
    serial_number: args.serialNumber ?? '',
    asset_tag: tag,
    asset_tag_normalized: normalizedTag,
    asset_tag_managed: managed,
    asset_tag_legacy_exempt: false,
    location: args.location ?? '',
    manufacturer: args.manufacturer ?? null,
    model: args.model ?? null,
    warranty_end_date: args.warrantyEndDate ?? null,
    rmm_provider: args.rmmProvider ?? null,
    rmm_device_id: args.rmmDeviceId ?? null,
    rmm_organization_id: args.rmmOrganizationId ?? null,
  });
  return assetId;
}

async function resetTenantData() {
  // Note: asset_custody_events has an append-only trigger in plain Postgres, so
  // each test creates unique asset_ids / serials / tags rather than deleting custody events.
  await admin('tenant_external_entity_mappings').whereIn('tenant', [TENANT_A, TENANT_B]).delete();
  await admin('workstation_assets').whereIn('tenant', [TENANT_A, TENANT_B]).delete();
  await admin('server_assets').whereIn('tenant', [TENANT_A, TENANT_B]).delete();
  // Delete only assets that do NOT have custody rows so the append-only trigger is never hit.
  await admin('assets')
    .whereIn('tenant', [TENANT_A, TENANT_B])
    .whereNotExists(function hasCustody() {
      this.select(admin.raw('1'))
        .from('asset_custody as ac')
        .whereRaw('ac.tenant = assets.tenant')
        .andWhereRaw('ac.asset_id = assets.asset_id');
    })
    .delete();
  await admin('asset_tag_claims')
    .whereIn('tenant', [TENANT_A, TENANT_B])
    .whereNotExists(function stillReferenced() {
      this.select(admin.raw('1'))
        .from('assets as a')
        .whereRaw('a.tenant = asset_tag_claims.tenant')
        .andWhereRaw('a.asset_tag_normalized = asset_tag_claims.normalized_tag');
    })
    .delete();
}

beforeAll(async () => {
  db = await createTestDbConnection({ runSeeds: false });
  admin = await getAdminConnection();

  for (const [tenant, name, email] of [
    [TENANT_A, 'Strong Key Tenant A', 'strong-key-a@example.test'],
    [TENANT_B, 'Strong Key Tenant B', 'strong-key-b@example.test'],
  ] as const) {
    await admin('tenants').insert({
      tenant,
      client_name: name,
      email,
      asset_tag_claims_required: false,
    });
  }

  // Seed asset_statuses for TENANT_A including a custom archived status.
  await admin('asset_statuses')
    .insert([
      { tenant: TENANT_A, slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true, display_order: 0 },
      { tenant: TENANT_A, slug: 'in_stock', label: 'In stock', kind: 'deployable', is_builtin: true, is_active: true, display_order: 1 },
      { tenant: TENANT_A, slug: 'maintenance', label: 'Maintenance', kind: 'pending', is_builtin: true, is_active: true, display_order: 2 },
      { tenant: TENANT_A, slug: 'inactive', label: 'Inactive', kind: 'undeployable', is_builtin: true, is_active: true, display_order: 3 },
      { tenant: TENANT_A, slug: 'retired', label: 'Retired', kind: 'archived', is_builtin: true, is_active: true, display_order: 4 },
      { tenant: TENANT_A, slug: 'held_by_msp', label: 'Held by MSP', kind: 'pending', is_builtin: true, is_active: true, display_order: 5 },
      { tenant: TENANT_A, slug: 'disposed_custom', label: 'Disposed (Custom)', kind: 'archived', is_builtin: false, is_active: true, display_order: 6 },
    ])
    .onConflict(['tenant', 'slug'])
    .ignore();

  // Seed sequence counter for ASSET numbering so create paths succeed.
  await admin('next_number')
    .insert({
      tenant: TENANT_A,
      entity_type: 'ASSET',
      prefix: 'AST-',
      last_number: 0,
      padding_length: 5,
    })
    .onConflict(['tenant', 'entity_type'])
    .ignore();

  const [uRow] = await admin('users')
    .insert({
      tenant: TENANT_A,
      username: 'strong-key-tech',
      hashed_password: 'not-a-real-hash',
      email: 'strong-key-tech@example.test',
      created_at: new Date(),
    })
    .returning('user_id');
  userA = String(uRow.user_id ?? uRow);

  const [cA1] = await admin('clients')
    .insert({ tenant: TENANT_A, client_name: 'Client Alpha' })
    .returning('client_id');
  clientA1 = String(cA1.client_id ?? cA1);

  const [cA2] = await admin('clients')
    .insert({ tenant: TENANT_A, client_name: 'Client Beta' })
    .returning('client_id');
  clientA2 = String(cA2.client_id ?? cA2);

  const [cB1] = await admin('clients')
    .insert({ tenant: TENANT_B, client_name: 'Other Tenant Client' })
    .returning('client_id');
  clientB1 = String(cB1.client_id ?? cB1);

  const [locRow] = await admin('stock_locations')
    .insert({ tenant: TENANT_A, name: 'Main Repair Bench', is_active: true })
    .returning('location_id');
  locationA = String(locRow.location_id ?? locRow);

  const [intRow] = await admin('rmm_integrations')
    .insert({
      tenant: TENANT_A,
      provider: 'datto',
      is_active: true,
      connected_at: new Date(),
      sync_status: 'completed',
      settings: JSON.stringify({}),
    })
    .returning('integration_id');
  integrationA = String(intRow.integration_id ?? intRow);

  await admin('rmm_organization_mappings').insert({
    tenant: TENANT_A,
    integration_id: integrationA,
    external_organization_id: 'site-alpha',
    external_organization_name: 'Alpha Site',
    client_id: clientA1,
    auto_sync_assets: true,
  });
}, 300_000);

afterAll(async () => {
  await admin?.destroy();
  await db?.destroy();
});

beforeEach(async () => {
  await resetTenantData();
});

describe('findStrongKeyAssetMatch against real PostgreSQL', () => {
  it('matches by normalized serial and falls back to managed/unmanaged asset_tag with FOR UPDATE inside transaction', async () => {
    const serialAssetId = await insertAsset({
      tenant: TENANT_A,
      clientId: clientA1,
      name: 'Serial Asset',
      status: 'held_by_msp',
      serialNumber: '  \tPG-SER-1001\r\n ',
      assetTag: 'PG-TAG-01',
    });
    const unmanagedTagAssetId = await insertAsset({
      tenant: TENANT_A,
      clientId: clientA1,
      name: 'Unmanaged Tag Asset',
      status: 'in_stock',
      serialNumber: '',
      assetTag: '  pg-legacy-99 ',
      assetTagNormalized: null,
      assetTagManaged: false,
    });

    await withTransaction(admin, async (trx) => {
      const serialRes = await findStrongKeyAssetMatch(trx, {
        tenant: TENANT_A,
        clientId: clientA1,
        integrationType: 'datto',
        serialNumber: 'pg-ser-1001',
        assetTag: 'PG-LEGACY-99',
        forUpdate: true,
      });
      expect(serialRes).toEqual({
        outcome: 'matched',
        matchKey: 'serial',
        assetId: serialAssetId,
        normalizedKey: 'pg-ser-1001',
      });

      const tagRes = await findStrongKeyAssetMatch(trx, {
        tenant: TENANT_A,
        clientId: clientA1,
        integrationType: 'datto',
        serialNumber: 'To Be Filled By O.E.M.',
        assetTag: 'pg-legacy-99',
        forUpdate: true,
      });
      expect(tagRes).toEqual({
        outcome: 'matched',
        matchKey: 'asset_tag',
        assetId: unmanagedTagAssetId,
        normalizedKey: 'PG-LEGACY-99',
      });
    });
  });

  it('enforces retired/archived status, client/tenant isolation, RMM vs Hudu vs tombstoned mappings, and ambiguity without fallback', async () => {
    // Retired + custom archived
    await insertAsset({ tenant: TENANT_A, clientId: clientA1, name: 'Retired', status: 'retired', serialNumber: 'PG-RET' });
    await insertAsset({ tenant: TENANT_A, clientId: clientA1, name: 'Custom Archived', status: 'disposed_custom', serialNumber: 'PG-ARCH' });
    // Cross-client & cross-tenant (assets.client_id is NOT NULL in Postgres)
    await insertAsset({ tenant: TENANT_A, clientId: clientA2, name: 'Client 2', serialNumber: 'PG-C2' });
    await insertAsset({ tenant: TENANT_B, clientId: clientB1, name: 'Tenant B', serialNumber: 'PG-TB' });

    // Mapped protections (base-column RMM fields + tenant_external_entity_mappings)
    await insertAsset({ tenant: TENANT_A, clientId: clientA1, name: 'RMM Provider Col', serialNumber: 'PG-RMM-COL', rmmProvider: 'datto', rmmDeviceId: null });
    const otherRmmId = await insertAsset({ tenant: TENANT_A, clientId: clientA1, name: 'Ninja Mapped', serialNumber: 'PG-OTHER-RMM' });
    const inboundRmmId = await insertAsset({ tenant: TENANT_A, clientId: clientA1, name: 'Inbound Mapped', serialNumber: 'PG-INBOUND' });
    const huduId = await insertAsset({ tenant: TENANT_A, clientId: clientA1, name: 'Hudu Only', serialNumber: 'PG-HUDU' });
    const tombId = await insertAsset({ tenant: TENANT_A, clientId: clientA1, name: 'Tombstoned', serialNumber: 'PG-TOMB' });

    await admin('tenant_external_entity_mappings').insert([
      {
        tenant: TENANT_A,
        integration_type: 'ninjaone',
        alga_entity_type: 'asset',
        alga_entity_id: otherRmmId,
        external_entity_id: 'ninja-1',
        deleted_at: null,
      },
      {
        tenant: TENANT_A,
        integration_type: 'asset:webhook-feed',
        alga_entity_type: 'asset',
        alga_entity_id: inboundRmmId,
        external_entity_id: 'wh-1',
        deleted_at: null,
      },
      {
        tenant: TENANT_A,
        integration_type: 'hudu',
        alga_entity_type: 'asset',
        alga_entity_id: huduId,
        external_entity_id: 'hudu-1',
        deleted_at: null,
      },
      {
        tenant: TENANT_A,
        integration_type: 'datto',
        alga_entity_type: 'asset',
        alga_entity_id: tombId,
        external_entity_id: 'datto-old',
        deleted_at: new Date(),
      },
    ]);

    // Ambiguous pair (one also has a unique tag to ensure no fallback to asset_tag)
    const dup1 = await insertAsset({ tenant: TENANT_A, clientId: clientA1, name: 'Dup 1', serialNumber: 'PG-DUP', assetTag: 'PG-UNIQUE-FALLBACK' });
    const dup2 = await insertAsset({ tenant: TENANT_A, clientId: clientA1, name: 'Dup 2', serialNumber: 'pg-dup', assetTag: 'PG-OTHER-FALLBACK' });

    for (const blocked of ['PG-RET', 'PG-ARCH', 'PG-C2', 'PG-TB', 'PG-RMM-COL', 'PG-OTHER-RMM', 'PG-INBOUND']) {
      expect(
        await findStrongKeyAssetMatch(admin, { tenant: TENANT_A, clientId: clientA1, integrationType: 'datto', serialNumber: blocked }),
        `expected ${blocked} to return none`,
      ).toEqual({ outcome: 'none' });
    }

    // Empty/null clientId always returns none without matching
    expect(
      await findStrongKeyAssetMatch(admin, { tenant: TENANT_A, clientId: null, integrationType: 'datto', serialNumber: 'PG-HUDU' }),
    ).toEqual({ outcome: 'none' });

    expect(
      await findStrongKeyAssetMatch(admin, { tenant: TENANT_A, clientId: clientA1, integrationType: 'datto', serialNumber: 'PG-HUDU' }),
    ).toMatchObject({ outcome: 'matched', assetId: huduId });

    expect(
      await findStrongKeyAssetMatch(admin, { tenant: TENANT_A, clientId: clientA1, integrationType: 'datto', serialNumber: 'PG-TOMB' }),
    ).toMatchObject({ outcome: 'matched', assetId: tombId });

    const amb = await findStrongKeyAssetMatch(admin, {
      tenant: TENANT_A,
      clientId: clientA1,
      integrationType: 'datto',
      serialNumber: 'PG-DUP',
      assetTag: 'PG-UNIQUE-FALLBACK',
    });
    expect(amb).toEqual({
      outcome: 'ambiguous',
      matchKey: 'serial',
      normalizedKey: 'pg-dup',
      candidateAssetIds: [dup1, dup2].sort(),
    });
  });
});

describe('ingestNormalizedRmmDeviceSnapshot end-to-end against real PostgreSQL', () => {
  it('auto-matches manual asset with open custody & append-only events, preserves manual fields, and resolves via mapping on second sync', async () => {
    const uniqueSerial = `CUST-SN-${randomUUID().slice(0, 8).toUpperCase()}`;
    const uniqueTag = `CUST-${randomUUID().slice(0, 6).toUpperCase()}`;
    const warrantyDate = '2028-06-15';

    const manualAssetId = await insertAsset({
      tenant: TENANT_A,
      clientId: clientA1,
      name: 'Client Laptop In Custody',
      status: 'held_by_msp',
      assetType: 'workstation',
      serialNumber: `  ${uniqueSerial}  `,
      assetTag: uniqueTag,
      location: 'Bench Shelf B2',
      manufacturer: 'Lenovo',
      model: 'ThinkPad X1 Carbon',
      warrantyEndDate: warrantyDate,
    });

    const custodyId = randomUUID();
    const eventId = randomUUID();
    await admin('asset_custody').insert({
      tenant: TENANT_A,
      custody_id: custodyId,
      asset_id: manualAssetId,
      client_id: clientA1,
      state: 'in_office',
      purpose: 'staging',
      holder_user_id: userA,
      location_id: locationA,
      next_action_party: 'msp',
    });
    await admin('asset_custody_events').insert({
      tenant: TENANT_A,
      event_id: eventId,
      custody_id: custodyId,
      asset_id: manualAssetId,
      event_type: 'received',
      actor_user_id: userA,
      to_location_id: locationA,
      to_holder_user_id: userA,
    });

    const extDevId = `datto-uid-${randomUUID().slice(0, 8)}`;

    // First sync: unmapped device matches manual asset by serial
    const first = await ingestNormalizedRmmDeviceSnapshot({
      tenant: TENANT_A,
      knex: admin,
      snapshot: {
        provider: 'datto',
        integrationId: integrationA,
        externalDeviceId: extDevId,
        externalScopeId: 'site-alpha',
        lifecycleState: 'active',
        assetType: 'workstation',
        displayName: 'RMM-AUTO-HOST',
        serialNumber: uniqueSerial.toLowerCase(),
        status: 'active',
        location: 'Datto Site Location',
        assetTag: `datto:${extDevId}`,
        agentStatus: 'online',
        lastSeenAt: '2026-12-01T10:00:00.000Z',
        warrantyEndDate: '2030-01-01',
        extension: {
          osType: 'Windows',
          osVersion: '11 Pro',
          manufacturer: 'Generic RMM',
          model: 'Generic Model',
        },
      },
    });

    expect(first).toEqual({
      externalDeviceId: extDevId,
      assetId: manualAssetId,
      action: 'updated',
    });

    const afterFirst = await admin('assets').where({ tenant: TENANT_A, asset_id: manualAssetId }).first();
    expect(afterFirst).toMatchObject({
      name: 'Client Laptop In Custody',
      location: 'Bench Shelf B2',
      status: 'held_by_msp',
      asset_tag: uniqueTag,
      client_id: clientA1,
      manufacturer: 'Lenovo',
      model: 'ThinkPad X1 Carbon',
      rmm_provider: 'datto',
      rmm_device_id: extDevId,
      rmm_organization_id: 'site-alpha',
      agent_status: 'online',
    });
    expect(new Date(afterFirst.warranty_end_date).toISOString().slice(0, 10)).toBe(warrantyDate);

    // Custody episode and append-only custody events remain completely intact
    const custodyRows = await admin('asset_custody').where({ tenant: TENANT_A, asset_id: manualAssetId });
    const eventRows = await admin('asset_custody_events').where({ tenant: TENANT_A, asset_id: manualAssetId });
    expect(custodyRows).toHaveLength(1);
    expect(custodyRows[0].custody_id).toBe(custodyId);
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0].event_id).toBe(eventId);

    // External mapping persisted
    const mappings = await admin('tenant_external_entity_mappings').where({
      tenant: TENANT_A,
      integration_type: 'datto',
      external_entity_id: extDevId,
    });
    expect(mappings).toHaveLength(1);
    expect(mappings[0].alga_entity_id).toBe(manualAssetId);

    // Second sync resolves via exactAssetMapping and preserves serial when incoming serial is omitted
    const second = await ingestNormalizedRmmDeviceSnapshot({
      tenant: TENANT_A,
      knex: admin,
      snapshot: {
        provider: 'datto',
        integrationId: integrationA,
        externalDeviceId: extDevId,
        externalScopeId: 'site-alpha',
        lifecycleState: 'offline',
        assetType: 'workstation',
        displayName: 'RMM-AUTO-HOST-2',
        serialNumber: null,
        agentStatus: 'offline',
        lastSeenAt: '2026-12-01T11:00:00.000Z',
      },
    });
    expect(second).toEqual({
      externalDeviceId: extDevId,
      assetId: manualAssetId,
      action: 'updated',
    });

    const afterSecond = await admin('assets').where({ tenant: TENANT_A, asset_id: manualAssetId }).first();
    expect(afterSecond.serial_number).toBe(`  ${uniqueSerial}  `);
    expect(afterSecond.status).toBe('held_by_msp');
    expect(afterSecond.agent_status).toBe('offline');
  });

  it('revives a tombstoned tenant_external_entity_mappings row in the same provider and realm without 23505 on idx_unique_alga_mapping', async () => {
    const uniqueSerial = `TOMB-SN-${randomUUID().slice(0, 8).toUpperCase()}`;
    const manualAssetId = await insertAsset({
      tenant: TENANT_A,
      clientId: clientA1,
      name: 'Previously Unlinked Manual Asset',
      status: 'held_by_msp',
      assetType: 'workstation',
      serialNumber: uniqueSerial,
      location: 'Intake Shelf C1',
      rmmProvider: null,
      rmmDeviceId: null,
    });

    const oldExternalId = `datto-old-${randomUUID().slice(0, 8)}`;
    const newExternalId = `datto-new-${randomUUID().slice(0, 8)}`;

    const [tombRow] = await admin('tenant_external_entity_mappings')
      .insert({
        tenant: TENANT_A,
        integration_type: 'datto',
        alga_entity_type: 'asset',
        alga_entity_id: manualAssetId,
        external_entity_id: oldExternalId,
        external_realm_id: 'site-alpha',
        sync_status: 'unlinked',
        deleted_at: new Date('2026-10-01T00:00:00.000Z'),
        metadata: { reason: 'unlinked' },
      })
      .returning('id');
    const tombstoneId = String(tombRow.id ?? tombRow);

    const result = await ingestNormalizedRmmDeviceSnapshot({
      tenant: TENANT_A,
      knex: admin,
      snapshot: {
        provider: 'datto',
        integrationId: integrationA,
        externalDeviceId: newExternalId,
        externalScopeId: 'site-alpha',
        lifecycleState: 'active',
        assetType: 'workstation',
        displayName: 'RMM-REVIVED-HOST',
        serialNumber: uniqueSerial.toLowerCase(),
        status: 'active',
        agentStatus: 'online',
        lastSeenAt: '2026-12-02T10:00:00.000Z',
        metadata: { source: 'revival_test' },
      },
    });

    expect(result).toEqual({
      externalDeviceId: newExternalId,
      assetId: manualAssetId,
      action: 'updated',
    });

    const mappings = await admin('tenant_external_entity_mappings').where({
      tenant: TENANT_A,
      integration_type: 'datto',
      alga_entity_type: 'asset',
      alga_entity_id: manualAssetId,
    });
    expect(mappings).toHaveLength(1);
    expect(mappings[0]).toMatchObject({
      id: tombstoneId,
      external_entity_id: newExternalId,
      external_realm_id: 'site-alpha',
      sync_status: 'synced',
      deleted_at: null,
    });

    const asset = await admin('assets').where({ tenant: TENANT_A, asset_id: manualAssetId }).first();
    expect(asset).toMatchObject({
      name: 'Previously Unlinked Manual Asset',
      status: 'held_by_msp',
      rmm_provider: 'datto',
      rmm_device_id: newExternalId,
      rmm_organization_id: 'site-alpha',
    });

    // Also verify re-tombstoning and re-ingesting with the SAME external_entity_id revives deleted_at = null cleanly.
    await admin('assets')
      .where({ tenant: TENANT_A, asset_id: manualAssetId })
      .update({ rmm_provider: null, rmm_device_id: null });
    await admin('tenant_external_entity_mappings')
      .where({ tenant: TENANT_A, id: tombstoneId })
      .update({ deleted_at: new Date('2026-12-03T00:00:00.000Z'), sync_status: 'unlinked' });

    const sameExtRes = await ingestNormalizedRmmDeviceSnapshot({
      tenant: TENANT_A,
      knex: admin,
      snapshot: {
        provider: 'datto',
        integrationId: integrationA,
        externalDeviceId: newExternalId,
        externalScopeId: 'site-alpha',
        lifecycleState: 'active',
        assetType: 'workstation',
        displayName: 'RMM-REVIVED-SAME-ID',
        serialNumber: uniqueSerial,
        status: 'active',
        agentStatus: 'online',
        lastSeenAt: '2026-12-04T10:00:00.000Z',
      },
    });
    expect(sameExtRes).toEqual({
      externalDeviceId: newExternalId,
      assetId: manualAssetId,
      action: 'updated',
    });

    const revivedSame = await admin('tenant_external_entity_mappings')
      .where({ tenant: TENANT_A, id: tombstoneId })
      .first();
    expect(revivedSame).toMatchObject({
      id: tombstoneId,
      external_entity_id: newExternalId,
      sync_status: 'synced',
      deleted_at: null,
    });
  });
});
