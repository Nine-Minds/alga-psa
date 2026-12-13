import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import { AlgaPayClient } from '@alga-psa/shared/lib/algapay';
import {
  AlgaPayConnectionService,
  algaPayCredentialsSecretName,
  algaPayPollHandleSecretName,
  assertAlgaPayConnectionUsable,
  type AlgaPaySecretStore,
} from '@alga-psa/billing/services/algapay/connectionService';
import { createKnexAlgaPayConnectionStore } from '@alga-psa/billing/services/algapay/connectionStore';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * AlgaPay connection lifecycle (plan pl-9b55ce36, S3) on migrated PostgreSQL, against the S1 simulator.
 *
 * This is the T001 portion owned by F003: connect two tenants to the simulated merchant, resume pending
 * verification, reject a cross-tenant write, and show that a revoked connection cannot pass the usability
 * guard. NOT covered here (slice S4, feature F004): changing the default merchant, installation rotation /
 * transfer, and stale-writer fencing. T001 therefore stays unchecked until S4 lands.
 *
 * Run: npx vitest run --root server src/test/integration/algapayConnectionLifecycle.integration.test.ts
 */

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_lifecycle_test_${randomUUID().replaceAll('-', '')}`;
const FK_VIOLATION = '23503';
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

async function control<T = any>(path: string, body: unknown = {}): Promise<T> {
  const res = await fetch(`${controlUrl}/control/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result?: T; error?: string };
  if (!json.ok) throw new Error(`control ${path}: ${json.error}`);
  return json.result as T;
}

function memorySecrets() {
  const data = new Map<string, string>();
  const store: AlgaPaySecretStore = {
    get: async (t, n) => data.get(`${t}/${n}`),
    set: async (t, n, v) => void data.set(`${t}/${n}`, v),
    delete: async (t, n) => void data.delete(`${t}/${n}`),
  };
  return { store, data };
}

describeDb('AlgaPay connection lifecycle (database + simulator)', () => {
  const secrets = memorySecrets();
  let service: AlgaPayConnectionService;
  let store: ReturnType<typeof createKnexAlgaPayConnectionStore>;

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    host = new EmulatorHost({ emulators: [algapay], controlPort: 0, ports: { algapay: 0 }, seed: 11 });
    const started = await host.start();
    controlUrl = `http://127.0.0.1:${started.controlPort}`;
    apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;
    store = createKnexAlgaPayConnectionStore(db, () => host.clock.now());
    service = new AlgaPayConnectionService({
      store,
      secrets: secrets.store,
      config: { environment: 'sandbox', installationId: 'integration-install' },
      clock: () => host.clock.now(),
      clientFactory: (accessToken) =>
        new AlgaPayClient({
          environment: 'sandbox', baseUrl: apiBaseUrl, accessToken, clock: () => host.clock.now(),
          sleep: async () => undefined, retry: { maxAttempts: 1, timeoutMs: 5000 },
        }),
    });
  }, 180_000);

  beforeEach(() => {
    host.clock.resetOffset();
  });

  afterAll(async () => {
    await host?.stop();
    await db?.destroy();
    const admin = knex({ client: 'pg', connection: {
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
    }, pool: { min: 0, max: 1 } });
    try { await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]); }
    finally { await admin.destroy(); }
  });

  async function connectTenant(tenant: string) {
    await service.start(tenant);
    const row = (await store.latest(tenant))!;
    const handle = (await secrets.store.get(tenant, algaPayPollHandleSecretName(row.connection_id)))!;
    await control('algapay/actions/approve-onboarding', { pollHandle: handle });
    return service.poll(tenant);
  }

  it('connects two tenants, resumes pending verification, rejects cross-tenant writes and revokes without touching financial rows', async () => {
    const tenantA = await createTenant(db, `AlgaPay A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `AlgaPay B ${randomUUID().slice(0, 6)}`);

    const a = await connectTenant(tenantA);
    const b = await connectTenant(tenantB);
    expect(a.status).toBe('ready');
    expect(b.status).toBe('ready');
    expect(a.connectionId).not.toBe(b.connectionId);
    expect(a.merchant?.displayName).toBeTruthy();

    // No credential or handle reached any column of either row.
    const rows = await db('algapay_connections').whereIn('tenant', [tenantA, tenantB]);
    const creds = secrets.data.get(`${tenantA}/${algaPayCredentialsSecretName(a.connectionId)}`)!;
    expect(creds).toBeTruthy();
    const { access_token, refresh_token } = JSON.parse(creds);
    expect(JSON.stringify(rows)).not.toContain(access_token);
    expect(JSON.stringify(rows)).not.toContain(refresh_token);

    // Resume pending verification from local state.
    await db('algapay_connections').where({ tenant: tenantA, connection_id: a.connectionId }).update({ status: 'pending_requirements' });
    await expect(assertAlgaPayConnectionUsable(store, tenantA)).rejects.toMatchObject({ code: 'connection_unusable' });
    const resumed = await service.start(tenantA);
    expect(resumed.approval).toBeNull();
    expect(resumed.view.connectionId).toBe(a.connectionId);
    expect(resumed.view.status).toBe('ready');
    expect(await db('algapay_connections').where({ tenant: tenantA })).toHaveLength(1);

    // Cross-tenant: service lookups miss, and the schema rejects a child row of A's connection under B.
    await expect(service.revoke(tenantB, a.connectionId)).rejects.toMatchObject({ code: 'not_found' });
    expect(await service.getStatus(tenantB, a.connectionId)).toBeNull();
    await expect(
      db('algapay_merchant_mappings').insert({
        tenant: tenantB, connection_id: a.connectionId, merchant_ref: 'm', provider: 'sandbox',
      }),
    ).rejects.toMatchObject({ code: FK_VIOLATION });

    // Financial rows survive revoke.
    await db('algapay_transaction_identities').insert({
      tenant: tenantA, connection_id: a.connectionId, transaction_id: 'txn-keep', transaction_kind: 'payment',
      amount_minor: 1000, currency_code: 'USD',
    });
    await db('algapay_merchant_mappings').insert({
      tenant: tenantA, connection_id: a.connectionId, merchant_ref: 'm', provider: 'sandbox',
    });
    const revoked = await service.revoke(tenantA);
    expect(revoked.status).toBe('disconnected');
    await expect(assertAlgaPayConnectionUsable(store, tenantA)).rejects.toMatchObject({ code: 'connection_unusable' });
    expect(secrets.data.has(`${tenantA}/${algaPayCredentialsSecretName(a.connectionId)}`)).toBe(false);
    const row = await db('algapay_connections').where({ tenant: tenantA, connection_id: a.connectionId }).first();
    expect(row.status).toBe('disconnected');
    expect(row.revoked_at).toBeTruthy();
    expect(await db('algapay_transaction_identities').where({ tenant: tenantA, transaction_id: 'txn-keep' })).toHaveLength(1);
    expect(await db('algapay_merchant_mappings').where({ tenant: tenantA, connection_id: a.connectionId })).toHaveLength(1);

    // Tenant B is unaffected.
    await expect(assertAlgaPayConnectionUsable(store, tenantB)).resolves.toMatchObject({ status: 'ready' });

    // Reconnecting after revoke starts a new row; history is kept.
    const again = await service.start(tenantA);
    expect(again.approval).not.toBeNull();
    expect(await db('algapay_connections').where({ tenant: tenantA })).toHaveLength(2);
  }, 120_000);

  it('keeps the credentials until the remote revoke succeeds; retries (even concurrently) finish it in the database', async () => {
    const tenantA = await createTenant(db, `AlgaPay R ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `AlgaPay S ${randomUUID().slice(0, 6)}`);
    const a = await connectTenant(tenantA);
    const credKey = `${tenantA}/${algaPayCredentialsSecretName(a.connectionId)}`;

    let down = true;
    const flaky = new AlgaPayConnectionService({
      store,
      secrets: secrets.store,
      config: { environment: 'sandbox', installationId: 'integration-install' },
      clock: () => host.clock.now(),
      clientFactory: (accessToken) =>
        new AlgaPayClient({
          environment: 'sandbox', baseUrl: apiBaseUrl, accessToken, clock: () => host.clock.now(),
          fetch: async (input, init) => {
            if (down && String(input).includes('/revoke')) throw new TypeError('network down');
            return fetch(input, init);
          },
          sleep: async () => undefined, retry: { maxAttempts: 1, timeoutMs: 5000 },
        }),
    });

    const view = await flaky.revoke(tenantA);
    expect(view.remoteRevokePending).toBe(true);
    let row = await db('algapay_connections').where({ tenant: tenantA, connection_id: a.connectionId }).first();
    expect(row).toMatchObject({ status: 'disconnected', health: 'revoked' });
    expect(row.revoked_at).toBeTruthy();
    expect(row.capabilities.remote_revoke_pending).toMatchObject({ reason: 'remote_revoke_failed', detail: 'transport_failure' });
    const intent = row.capabilities.remote_revoke_pending;
    expect(intent.idempotency_key).toMatch(/^idem_revoke_/);
    expect(intent.request).toMatchObject({ reason: expect.any(String) });
    expect(secrets.data.has(credKey)).toBe(true);
    await expect(assertAlgaPayConnectionUsable(store, tenantA)).rejects.toMatchObject({ code: 'connection_unusable' });

    // Another tenant cannot retry it.
    await expect(flaky.retryRemoteRevoke(tenantB, a.connectionId)).rejects.toMatchObject({ code: 'not_found' });
    expect(secrets.data.has(credKey)).toBe(true);

    down = false;
    const results = await Promise.all([1, 2, 3].map(() => flaky.retryRemoteRevoke(tenantA, a.connectionId)));
    for (const r of results) expect(r.remoteRevokePending).toBe(false);
    row = await db('algapay_connections').where({ tenant: tenantA, connection_id: a.connectionId }).first();
    expect(row.capabilities.remote_revoke_pending ?? null).toBeNull();
    // Confirmation outlives the pending state and carries the remote revoked_at.
    expect(row.capabilities.remote_revoke_confirmation?.remote_revoked_at).toBeTruthy();
    expect(secrets.data.has(credKey)).toBe(false);
  }, 120_000);
});
