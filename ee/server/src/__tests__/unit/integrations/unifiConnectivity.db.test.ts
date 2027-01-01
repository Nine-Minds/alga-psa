import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDbConnection } from '../../../../../../server/test-utils/dbConfig';
import { createTenant } from '../../../../../../shared/workflow/runtime/actions/__tests__/_dbTestUtils';
import {
  processRmmAlertEvent,
  registerRmmAlertFetcher,
  runRmmAlertReconciliation,
} from '@alga-psa/shared/rmm/alerts';
import { ingestNormalizedRmmDeviceSnapshot, observeMappedRmmDevice } from '@alga-psa/shared/rmm/sharedAssetIngestionService';
import { createUniFiAlertFetcher } from '../../../lib/integrations/unifi/alerts/reconciliationFetcher';
import { runUniFiDeviceSync, runUniFiFullSync } from '../../../lib/integrations/unifi/sync/syncEngine';
import { parseDevice, type UniFiClientSurface } from '../../../lib/integrations/unifi/unifiApiClient';

const scopeKey = 'console:site';
const deviceId = 'shared-device-id';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 12, minute));
const iso = (minute: number) => at(minute).toISOString();
const device = (state: string, fields: Record<string, unknown> = {}) =>
  parseDevice({ id: deviceId, model: 'USW-Pro', state, ...fields });

let db: Knex;

beforeAll(async () => {
  db = await createTestDbConnection({ recreate: false });
});

afterAll(async () => {
  await db?.destroy();
});

async function fixture(site = scopeKey) {
  const tenant = await createTenant(db, 'UniFi connectivity');
  const clientId = randomUUID();
  const integrationId = randomUUID();
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'UniFi client', billing_cycle: 'monthly' });
  await db('rmm_integrations').insert({
    tenant,
    integration_id: integrationId,
    provider: 'unifi',
    is_active: true,
    settings: { offlineGraceMinutes: 0 },
  });
  await db('rmm_organization_mappings').insert({
    tenant,
    integration_id: integrationId,
    external_organization_id: site,
    client_id: clientId,
  });
  return { tenant, integrationId, site };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function syncInput(
  reading: ReturnType<typeof device>,
  minute: number,
  listDevices = async () => [reading],
) {
  const client: UniFiClientSurface = {
    testConnection: async () => undefined,
    listConsoles: async () => [],
    listSites: async () => ({ sites: [], failures: [] }),
    listSitesForHost: async () => [],
    listDevices,
    getDevice: async () => reading,
  };
  return { knex: db, client, now: () => at(minute), publishEvent: async () => undefined };
}

async function reconcile(
  target: Fixture,
  reading: ReturnType<typeof device>,
  minute: number,
  listDevices = async () => [reading],
) {
  registerRmmAlertFetcher('unifi', createUniFiAlertFetcher({
    getKnex: async () => db,
    createClient: async () => ({ listDevices }),
    now: () => at(minute),
  }));
  return runRmmAlertReconciliation(
    { knex: db },
    { tenantId: target.tenant, integrationId: target.integrationId, provider: 'unifi' },
  );
}

function asset(target: Fixture, site = target.site) {
  return db('assets').where({
    tenant: target.tenant,
    rmm_provider: 'unifi',
    rmm_device_id: deviceId,
    rmm_organization_id: site,
  }).first();
}

async function expectConnectivity(target: Fixture, state: string | null, minute: number | null) {
  const row = await asset(target);
  expect(row.agent_status).toBe(state);
  expect(row.last_seen_at?.toISOString() ?? null).toBe(minute === null ? null : iso(minute));
}

type Path = 'sync' | 'reconciliation';

function observe(path: Path, target: Fixture, reading: ReturnType<typeof device>, minute: number) {
  return path === 'sync'
    ? runUniFiFullSync(target, syncInput(reading, minute))
    : reconcile(target, reading, minute);
}

/** Everything a sighting must leave untouched when the device is offline. */
async function connectivityOutcome(target: Fixture) {
  const row = await asset(target);
  const mapping = await db('tenant_external_entity_mappings')
    .where({ tenant: target.tenant, external_entity_id: deviceId }).first('metadata');
  return {
    agentStatus: row.agent_status,
    observedAt: mapping.metadata.connectivityObservedAt,
    requestedAt: mapping.metadata.connectivityRequestedAt,
    conditions: await db('rmm_condition_states').where({ tenant: target.tenant })
      .select('state', 'last_observation_at', 'last_observation_kind', 'last_trusted_evidence_at', 'pending_since'),
    alerts: await db('rmm_alerts').where({ tenant: target.tenant }).select('status', 'triggered_at'),
  };
}

const alertStatuses = async (target: Fixture) =>
  (await db('rmm_alerts').where({ tenant: target.tenant })).map(({ status }) => status);

describe('UniFi connectivity persistence', () => {
  describe.each(['sync', 'reconciliation'] as const)('last seen through %s', (path) => {
    it.each([
      ['no state-change time', {}],
      ['a current state-change time', { lastStateChangeAt: iso(2) }],
    ])('stores an OFFLINE last-seen time without other effects, with %s', async (_label, fields) => {
      const without = await fixture();
      const withSighting = await fixture();
      const cases = [
        { target: without, reading: device('OFFLINE', fields) },
        { target: withSighting, reading: device('OFFLINE', { ...fields, lastSeenAt: iso(2) }) },
      ];
      for (const { target, reading } of cases) {
        await runUniFiFullSync(target, syncInput(device('ONLINE', { lastSeenAt: iso(0) }), 1));
        await observe(path, target, reading, 3);
      }
      await expectConnectivity(without, 'offline', 0);
      await expectConnectivity(withSighting, 'offline', 2);
      expect(await connectivityOutcome(withSighting)).toEqual(await connectivityOutcome(without));

      // The following alert check reaches the same outcome either way.
      for (const { target, reading } of cases) await reconcile(target, reading, 4);
      expect(await connectivityOutcome(withSighting)).toEqual(await connectivityOutcome(without));
      expect(await alertStatuses(withSighting)).toEqual(['active']);
    });

    it('fills in the sighting of an offline asset that never had one', async () => {
      const without = await fixture();
      const withSighting = await fixture();
      for (const target of [without, withSighting]) {
        await runUniFiFullSync(target, syncInput(device('OFFLINE'), 1));
        await expectConnectivity(target, 'offline', null);
      }
      await observe(path, without, device('OFFLINE'), 2);
      await observe(path, withSighting, device('OFFLINE', { lastSeenAt: iso(0) }), 2);
      await expectConnectivity(without, 'offline', null);
      await expectConnectivity(withSighting, 'offline', 0);
      expect(await connectivityOutcome(withSighting)).toEqual(await connectivityOutcome(without));
    });

    it.each([
      ['invalid', 'nonsense'],
      ['older than the recorded state', iso(0)],
    ])('stores an OFFLINE last-seen time when the state-change time is %s', async (_label, changedAt) => {
      const target = await fixture();
      await runUniFiFullSync(target, syncInput(device('ONLINE', { lastSeenAt: iso(0) }), 2));
      await observe(path, target, device('OFFLINE', { lastStateChangeAt: changedAt, lastSeenAt: iso(1) }), 3);
      await expectConnectivity(target, 'online', 1);
      expect((await connectivityOutcome(target)).observedAt).toBe(iso(2));
      expect(await alertStatuses(target)).toEqual([]);
    });

    it.each([
      ['absent', {}],
      ['unzoned', { lastSeenAt: '2026-12-20T12:02:00' }],
      ['in the future', { lastSeenAt: iso(30) }],
    ])('leaves the sighting alone when an OFFLINE last-seen time is %s', async (_label, fields) => {
      const target = await fixture();
      await runUniFiFullSync(target, syncInput(device('ONLINE'), 1));
      await observe(path, target, device('OFFLINE', { lastStateChangeAt: iso(2), ...fields }), 3);
      await expectConnectivity(target, 'offline', 1);
    });

    it('shows the check time for an online device with only an old state-change time', async () => {
      const target = await fixture();
      await runUniFiFullSync(target, syncInput(device('UPDATING'), 1));
      const reading = device('ONLINE', { lastStateChangeAt: iso(0) });
      await observe(path, target, reading, 3);
      await expectConnectivity(target, 'online', 3);
      await observe(path, target, reading, 6);
      await expectConnectivity(target, 'online', 6);
      expect((await connectivityOutcome(target)).observedAt).toBe(iso(0));
    });

    it('never moves the sighting backwards for a delayed poll', async () => {
      const target = await fixture();
      const reading = device('ONLINE', { lastStateChangeAt: iso(0) });
      await runUniFiFullSync(target, syncInput(reading, 5));
      await observe(path, target, reading, 4);
      await observe(path, target, device('ONLINE'), 3);
      await observe(path, target, device('OFFLINE', { lastSeenAt: iso(2) }), 2);
      await expectConnectivity(target, 'online', 5);
    });

    it.each([1, 2])('refuses an ONLINE reading that changed at minute %i, no newer than the outage', async (changedAt) => {
      const target = await fixture();
      await runUniFiFullSync(target, syncInput(device('ONLINE'), 1));
      await reconcile(target, device('OFFLINE', { lastStateChangeAt: iso(2) }), 3);
      await observe(path, target, device('ONLINE', { lastStateChangeAt: iso(changedAt) }), 4);
      await expectConnectivity(target, 'offline', 1);
      expect(await alertStatuses(target)).toEqual(['active']);
    });
  });

  describe.each(['reconciliation', 'sync'] as const)('uncertain %s polls', (uncertainPath) => {
    describe.each(['offline', 'online'] as const)('with an %s asset', (stableStatus) => {
      it.each(['failed site', 'empty listing', 'updating', 'rejected transition'] as const)(
        'blocks delayed status changes after a newer %s poll',
        async (scenario) => {
          const target = await fixture();
          await runUniFiFullSync(target, syncInput(device('ONLINE'), 1));
          await reconcile(target, device('OFFLINE'), 2);
          if (stableStatus === 'online') await reconcile(target, device('ONLINE'), 3);
          const contraryState = stableStatus === 'offline' ? 'ONLINE' : 'OFFLINE';
          const reading = scenario === 'rejected transition'
            ? device(contraryState, { lastStateChangeAt: iso(1), lastSeenAt: '2026-12-20T12:01:30.000Z' })
            : device('UPDATING');
          const listDevices = async () => {
            if (scenario === 'failed site') throw new Error('unavailable');
            return scenario === 'empty listing' ? [] : [reading];
          };
          if (uncertainPath === 'reconciliation') await reconcile(target, reading, 5, listDevices);
          else await runUniFiFullSync(target, syncInput(reading, 5, listDevices));
          await expectConnectivity(target, stableStatus, stableStatus === 'offline' ? 1 : 3);
          if (scenario === 'rejected transition') {
            await reconcile(target, reading, 5, listDevices);
            await expectConnectivity(target, stableStatus, stableStatus === 'offline' ? 1 : 3);
          }

          expect(await reconcile(target, device(contraryState), 4)).toMatchObject({ ingested: 0, resolved: 0 });
          await expectConnectivity(target, stableStatus, stableStatus === 'offline' ? 4 : 3);
          const alerts = await db('rmm_alerts').where({ tenant: target.tenant });
          expect(alerts.map(({ status }) => status)).toEqual([stableStatus === 'offline' ? 'active' : 'resolved']);

          const fresh = await reconcile(target, device(contraryState), 6);
          expect(fresh).toMatchObject(stableStatus === 'offline' ? { resolved: 1 } : { ingested: 1 });
          await expectConnectivity(target, stableStatus === 'offline' ? 'online' : 'offline', stableStatus === 'offline' ? 6 : 3);
        },
      );
    });
  });

  it('holds alert transitions from a stale poll even when its status agrees with the asset', async () => {
    const target = await fixture();
    await runUniFiFullSync(target, syncInput(device('OFFLINE'), 1));
    await runUniFiFullSync(target, syncInput(device('UPDATING'), 5));
    expect((await reconcile(target, device('OFFLINE'), 4)).ingested).toBe(0);
    expect((await reconcile(target, device('OFFLINE'), 5)).ingested).toBe(0);
    await expectConnectivity(target, 'offline', null);
    expect((await reconcile(target, device('OFFLINE'), 6)).ingested).toBe(1);
  });

  it('uses the condition boundary when an earlier draft did not record it on the asset mapping', async () => {
    const target = await fixture();
    await runUniFiFullSync(target, syncInput(device('ONLINE'), 1));
    await reconcile(target, device('OFFLINE'), 2);
    await reconcile(target, device('UPDATING'), 5);
    const mappings = db('tenant_external_entity_mappings').where({
      tenant: target.tenant, external_entity_id: deviceId, external_realm_id: scopeKey,
    });
    const mapping = await mappings.first('metadata');
    await mappings.update({ metadata: { ...mapping.metadata, connectivityRequestedAt: iso(2) } });

    await runUniFiFullSync(target, syncInput(device('ONLINE'), 4));
    await expectConnectivity(target, 'offline', 4);
    expect((await reconcile(target, device('ONLINE'), 6)).resolved).toBe(1);
    await expectConnectivity(target, 'online', 6);
  });

  it.each(['sync', 'reconciliation'] as const)(
    'keeps an outage and its asset offline after a delayed online %s poll',
    async (path) => {
      const target = await fixture();
      await runUniFiFullSync(target, syncInput(device('ONLINE'), 1));
      expect((await reconcile(target, device('OFFLINE', { lastStateChangeAt: iso(2) }), 5)).ingested).toBe(1);

      if (path === 'sync') {
        await runUniFiFullSync(target, syncInput(device('ONLINE'), 4));
      } else {
        expect((await reconcile(target, device('ONLINE'), 4)).resolved).toBe(0);
      }
      await expectConnectivity(target, 'offline', 4);
      expect((await db('rmm_alerts').where({ tenant: target.tenant }).first()).status).toBe('active');

      // A fresh poll confirming the same transition also advances request ordering.
      await reconcile(target, device('OFFLINE', { lastStateChangeAt: iso(2) }), 7);
      await runUniFiFullSync(target, syncInput(device('ONLINE'), 6));
      await expectConnectivity(target, 'offline', 6);
    },
  );

  it.each(['sync', 'reconciliation'] as const)(
    'keeps a recovered asset online after a delayed offline %s poll',
    async (path) => {
      const target = await fixture();
      await runUniFiFullSync(target, syncInput(device('ONLINE'), 0));
      expect((await reconcile(target, device('OFFLINE'), 1)).ingested).toBe(1);
      expect((await reconcile(target, device('ONLINE', { lastStateChangeAt: iso(2) }), 5)).resolved).toBe(1);

      if (path === 'sync') {
        await runUniFiDeviceSync({ ...target, scopeKey, deviceId }, syncInput(device('OFFLINE'), 4));
      } else {
        expect((await reconcile(target, device('OFFLINE'), 4)).ingested).toBe(0);
      }
      await expectConnectivity(target, 'online', 5);
      const alerts = await db('rmm_alerts').where({ tenant: target.tenant });
      expect(alerts.map(({ status }) => status)).toEqual(['resolved']);
    },
  );

  it('shares ordering across full sync, recovery, and the durable alert pipeline', async () => {
    const target = await fixture();
    const initial = await runUniFiFullSync(target, syncInput(device('ONLINE', { lastSeenAt: iso(0) }), 1));
    expect(initial.items_created).toBe(1);
    await expectConnectivity(target, 'online', 0);

    const current = device('ONLINE', { lastSeenAt: iso(2) });
    const single = await runUniFiDeviceSync({ ...target, scopeKey, deviceId }, syncInput(current, 2));
    expect(single.assetId).toBe((await asset(target)).asset_id);
    await expectConnectivity(target, 'online', 2);
    const syncTime = (await asset(target)).last_rmm_sync_at;

    const outage = device('OFFLINE', { lastStateChangeAt: iso(3) });
    expect((await reconcile(target, outage, 3)).ingested).toBe(1);
    await expectConnectivity(target, 'offline', 2);
    const alert = await db('rmm_alerts').where({ tenant: target.tenant, status: 'active' }).first();
    expect(alert.asset_id).toBe(single.assetId);
    expect((await asset(target)).last_rmm_sync_at).toEqual(syncTime);
    expect((await reconcile(target, outage, 3)).ingested).toBe(0);

    // Both a stale request and an equal-time conflicting response retain Offline.
    await runUniFiFullSync(target, syncInput(current, 2));
    await runUniFiFullSync(target, syncInput(device('ONLINE', { lastStateChangeAt: iso(3), lastSeenAt: iso(2) }), 4));
    await expectConnectivity(target, 'offline', 2);

    expect((await reconcile(target, device('ONLINE'), 5)).resolved).toBe(1);
    await expectConnectivity(target, 'online', 5);

    // A later reconciliation can carry an older provider state transition.
    expect((await reconcile(target, outage, 6)).ingested).toBe(0);
    await expectConnectivity(target, 'online', 5);

    // Other alert classes use the same pipeline without writing connectivity.
    await processRmmAlertEvent({ knex: db }, {
      tenantId: target.tenant,
      integrationId: target.integrationId,
      provider: 'unifi',
      externalDeviceId: deviceId,
      externalOrganizationId: scopeKey,
      externalAlertId: 'firmware',
      activityType: 'FIRMWARE',
      alertClass: 'firmware',
      severity: 'moderate',
      occurredAt: iso(7),
      kind: 'triggered',
      raw: {},
    });
    const unrelated = await db('rmm_alerts').where({ tenant: target.tenant, external_alert_id: 'firmware' }).first();
    expect(unrelated.asset_id).toBe(single.assetId);
    await expectConnectivity(target, 'online', 5);
  });

  it('keeps uncertainty, invalid provider times and failed reads from creating evidence', async () => {
    const target = await fixture();
    await runUniFiFullSync(target, syncInput(device('UPDATING'), 1));
    await expectConnectivity(target, null, null);
    await runUniFiFullSync(target, syncInput(device('ONLINE', {
      lastSeenAt: '2026-02-30T00:00:00Z',
      lastStateChangeAt: '2026-12-20T12:00:00',
    }), 2));
    await expectConnectivity(target, null, null);

    await reconcile(target, device('ONLINE'), 3);
    await expectConnectivity(target, 'online', 3);
    await reconcile(target, device('OFFLINE', { lastStateChangeAt: iso(10) }), 4);
    await reconcile(target, device('OFFLINE'), 5, async () => { throw new Error('unavailable'); });
    await runUniFiFullSync(target, syncInput(device('OFFLINE'), 6, async () => { throw new Error('unavailable'); }));
    await expectConnectivity(target, 'online', 3);
  });

  it('keeps identical device IDs scoped to their tenant, integration and site', async () => {
    const target = await fixture();
    const other = await fixture();
    const otherSite = 'other-console:site';
    const mapped = await db('rmm_organization_mappings').where({ tenant: target.tenant }).first();
    await db('rmm_organization_mappings').insert({
      tenant: target.tenant,
      integration_id: target.integrationId,
      external_organization_id: otherSite,
      client_id: mapped.client_id,
    });
    const otherIntegrationId = randomUUID();
    await db('rmm_integrations').insert({
      tenant: target.tenant,
      integration_id: otherIntegrationId,
      provider: 'ninjaone',
    });
    const otherProviderAsset = await ingestNormalizedRmmDeviceSnapshot({
      tenant: target.tenant,
      knex: db,
      resolvedClientId: mapped.client_id,
      snapshot: {
        provider: 'ninjaone',
        integrationId: otherIntegrationId,
        externalDeviceId: deviceId,
        externalScopeId: scopeKey,
        lifecycleState: 'active',
        assetType: 'workstation',
        displayName: 'Other integration',
        lastSeenAt: iso(0),
      },
    });
    for (const owner of [target, other]) {
      await runUniFiFullSync(owner, syncInput(device('ONLINE'), 1));
    }
    expect((await asset(target, otherSite)).asset_id).not.toBe((await asset(target)).asset_id);

    // A valid integration ID from another tenant cannot authorize the write.
    await expect(observeMappedRmmDevice(db, target.tenant, {
      provider: 'unifi',
      integrationId: other.integrationId,
      externalDeviceId: deviceId,
      externalScopeId: scopeKey,
      agentStatus: 'offline',
      connectivityObservedAt: iso(2),
    })).rejects.toThrow('does not match a configured integration');
    await expectConnectivity(target, 'online', 1);

    registerRmmAlertFetcher('unifi', createUniFiAlertFetcher({
      getKnex: async () => db,
      createClient: async () => ({
        listDevices: async ({ hostId }) => hostId === 'other-console' ? [device('OFFLINE')] : [],
      }),
      now: () => at(3),
    }));
    await runRmmAlertReconciliation(
      { knex: db },
      { tenantId: target.tenant, integrationId: target.integrationId, provider: 'unifi' },
    );
    await expectConnectivity(target, 'online', 1);
    await expectConnectivity(other, 'online', 1);
    const offlineAsset = await asset(target, otherSite);
    expect(offlineAsset.agent_status).toBe('offline');
    expect(offlineAsset.last_seen_at.toISOString()).toBe(iso(1));
    const alert = await db('rmm_alerts').where({ tenant: target.tenant, status: 'active' }).first();
    expect(alert.asset_id).toBe(offlineAsset.asset_id);
    const otherIntegrationAsset = await db('assets')
      .where({ tenant: target.tenant, asset_id: otherProviderAsset.assetId }).first();
    expect(otherIntegrationAsset.agent_status).toBe('online');
    expect(otherIntegrationAsset.last_seen_at.toISOString()).toBe(iso(0));

    const scopedAlert = await processRmmAlertEvent({ knex: db }, {
      tenantId: target.tenant,
      integrationId: otherIntegrationId,
      provider: 'ninjaone',
      externalDeviceId: deviceId,
      externalOrganizationId: scopeKey,
      assetMappingRealmId: otherSite,
      externalAlertId: 'missing-realm-mapping',
      severity: 'moderate',
      occurredAt: iso(4),
      kind: 'triggered',
      raw: {},
    });
    const unmatchedAlert = await db('rmm_alerts').where({ tenant: target.tenant, alert_id: scopedAlert.alertId }).first();
    expect(unmatchedAlert.asset_id).toBeNull();
  });

  it('serializes a slow older sync against a newer reconciliation write', async () => {
    const target = await fixture();
    await runUniFiFullSync(target, syncInput(device('ONLINE'), 1));

    let markStarted!: () => void;
    let finishListing!: (value: ReturnType<typeof device>[]) => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const listing = new Promise<ReturnType<typeof device>[]>((resolve) => { finishListing = resolve; });
    const reading = device('ONLINE', { lastSeenAt: iso(0) });
    const olderSync = runUniFiFullSync(target, syncInput(reading, 2, () => {
      markStarted();
      return listing;
    }));

    try {
      await started;
      await reconcile(target, device('OFFLINE'), 3);
    } finally {
      finishListing([reading]);
      await olderSync;
    }
    await expectConnectivity(target, 'offline', 1);
  });

  it('serializes concurrent first syncs and keeps the newer status and older positive sighting', async () => {
    const target = await fixture();
    const syncTarget = { ...target, scopeKey, deviceId };
    const results = await Promise.all([
      runUniFiDeviceSync(syncTarget, syncInput(device('OFFLINE'), 2)),
      runUniFiDeviceSync(syncTarget, syncInput(device('ONLINE'), 1)),
    ]);
    expect(results.map(({ action }) => action).sort()).toEqual(['created', 'updated']);
    expect(results[0].assetId).toBe(results[1].assetId);
    await expectConnectivity(target, 'offline', 1);
  });
});
