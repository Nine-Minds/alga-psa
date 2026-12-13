import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EmulatorHost } from '../../../emulators/host/src/index';
import algapay from '../../../emulators/algapay/src/index';
import { AlgaPayClient, type ConnectionCredentials } from '@alga-psa/shared/lib/algapay';
import {
  AlgaPayConnectionError,
  AlgaPayConnectionService,
  algaPayCredentialsSecretName,
  algaPayPollHandleSecretName,
  assertAlgaPayConnectionUsable,
  mapConnectionCurrentToPatch,
} from '../../src/services/algapay/connectionService';
import { deriveTenantRef, type AlgaPayServerConfig } from '../../src/services/algapay/connectionConfig';
import { createMemorySecrets, createMemoryStore } from './memoryStore';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const CONFIG: AlgaPayServerConfig = { environment: 'sandbox', installationId: 'install-test-1' };

let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;
/** Service clock; follows the simulator clock unless a test pins it. */
let pinnedNow: Date | null = null;
const now = () => pinnedNow ?? host.clock.now();

async function control<T = any>(path: string, body: unknown = {}): Promise<T> {
  const res = await fetch(`${controlUrl}/control/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result?: T; error?: string };
  if (!json.ok) throw new Error(`control ${path}: ${json.error}`);
  return json.result as T;
}

function build(opts: { fetch?: typeof fetch } = {}) {
  const secrets = createMemorySecrets();
  const db = createMemoryStore(now);
  const service = new AlgaPayConnectionService({
    config: CONFIG,
    store: db.store,
    secrets: secrets.secrets,
    clock: now,
    clientFactory: (accessToken) =>
      new AlgaPayClient({
        environment: 'sandbox',
        baseUrl: apiBaseUrl,
        accessToken,
        clock: now,
        fetch: opts.fetch,
        sleep: async () => undefined,
        rng: () => 0.5,
        retry: { maxAttempts: 1, timeoutMs: 5000 },
      }),
  });
  return { service, secrets, db };
}

async function handleOf(s: ReturnType<typeof build>, tenant: string) {
  const row = (await s.db.store.latest(tenant))!;
  return (await s.secrets.secrets.get(tenant, algaPayPollHandleSecretName(row.connection_id)))!;
}

async function connect(s: ReturnType<typeof build>, tenant = TENANT_A) {
  await s.service.start(tenant);
  await control('algapay/actions/approve-onboarding', { pollHandle: await handleOf(s, tenant) });
  return s.service.poll(tenant);
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [algapay], controlPort: 0, ports: { algapay: 0 }, seed: 7 });
  const started = await host.start();
  controlUrl = `http://127.0.0.1:${started.controlPort}`;
  apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;
});
afterAll(async () => {
  await host.stop();
});
beforeEach(async () => {
  pinnedNow = null;
  host.clock.resetOffset();
  await host.reset('algapay');
});

describe('AlgaPay connection lifecycle (S3) against the S1 simulator', () => {
  it('start returns only the approval URL and expiry; the poll handle stays in the secret store', async () => {
    const s = build();
    const { view, approval } = await s.service.start(TENANT_A);
    expect(approval?.approvalUrl).toMatch(/^https?:\/\//);
    expect(approval?.expiresAt).toBeTruthy();
    expect(view.status).toBe('pending_authorization');
    const handle = await handleOf(s, TENANT_A);
    expect(handle).toBeTruthy();
    expect(JSON.stringify({ view, approval })).not.toContain(handle);
    expect(JSON.stringify(s.db.writes)).not.toContain(handle);
    // identity is derived server side
    const row = s.db.rows()[0];
    expect(row.tenant_ref).toBe(deriveTenantRef(CONFIG, TENANT_A));
    expect(row.tenant_ref).not.toContain(TENANT_A);
  });

  it('a pending poll leaves state unchanged', async () => {
    const s = build();
    await s.service.start(TENANT_A);
    const before = JSON.stringify(s.db.rows());
    const writesBefore = s.db.writes.length;
    const view = await s.service.poll(TENANT_A);
    expect(view.status).toBe('pending_authorization');
    expect(JSON.stringify(s.db.rows())).toBe(before);
    expect(s.db.writes.length).toBe(writesBefore);
  });

  it('approval stores credentials only in the secret store and never in DB writes or results', async () => {
    const s = build();
    await s.service.start(TENANT_A);
    await control('algapay/actions/approve-onboarding', { pollHandle: await handleOf(s, TENANT_A) });
    const handle = await handleOf(s, TENANT_A);
    const view = await s.service.poll(TENANT_A);
    expect(view.status).toBe('ready');
    const row = s.db.rows()[0];
    const creds = JSON.parse((await s.secrets.secrets.get(TENANT_A, algaPayCredentialsSecretName(row.connection_id)))!) as ConnectionCredentials;
    expect(creds.access_token).toBeTruthy();
    for (const secret of [creds.access_token, creds.refresh_token, handle]) {
      expect(JSON.stringify(s.db.writes)).not.toContain(secret);
      expect(JSON.stringify(s.db.rows())).not.toContain(secret);
      expect(JSON.stringify(view)).not.toContain(secret);
    }
    // handle cleared
    expect(await s.secrets.secrets.get(TENANT_A, algaPayPollHandleSecretName(row.connection_id))).toBeUndefined();
    expect(view.merchant?.displayName).toBeTruthy();
    expect(s.db.rows()[0].tenant).toBe(TENANT_A);
  });

  it('a second poll does not exchange again', async () => {
    const calls: string[] = [];
    const s = build({
      fetch: async (input, init) => {
        calls.push(String(input));
        return fetch(input, init);
      },
    });
    await connect(s);
    const exchanges = () => calls.filter((c) => c.includes('/connections/exchange')).length;
    expect(exchanges()).toBe(1);
    await s.service.poll(TENANT_A);
    await s.service.poll(TENANT_A);
    expect(exchanges()).toBe(1);
  });

  it('an expired flow restarts on a new handle without duplicating the row', async () => {
    const s = build();
    await s.service.start(TENANT_A);
    const first = await handleOf(s, TENANT_A);
    host.clock.advance('31m');
    const expired = await s.service.poll(TENANT_A);
    expect(expired.flow.state).toBe('expired');
    const restarted = await s.service.start(TENANT_A);
    expect(restarted.approval).not.toBeNull();
    expect(s.db.rows()).toHaveLength(1);
    expect(await handleOf(s, TENANT_A)).not.toBe(first);
    expect(restarted.view.flow.state).toBe('awaiting_approval');
  });

  it('an abandoned flow restarts on the same row', async () => {
    const s = build();
    await s.service.start(TENANT_A);
    await control('algapay/actions/abandon-onboarding', { pollHandle: await handleOf(s, TENANT_A) });
    expect((await s.service.poll(TENANT_A)).flow.state).toBe('abandoned');
    await s.service.start(TENANT_A);
    expect(s.db.rows()).toHaveLength(1);
  });

  it('resumes pending verification from local state and refreshes from GET current', async () => {
    const s = build();
    await control('algapay/seed/connection', {});
    await s.service.start(TENANT_A);
    await control('algapay/actions/approve-onboarding', { pollHandle: await handleOf(s, TENANT_A) });
    await s.service.poll(TENANT_A);
    const row = s.db.rows()[0];
    // Make the local row look mid-verification, then resume.
    await s.db.store.transaction(TENANT_A, (tx) =>
      tx.update(TENANT_A, row.connection_id, { status: 'pending_requirements' }),
    );
    const resumed = await s.service.start(TENANT_A);
    expect(resumed.approval).toBeNull();
    expect(resumed.view.status).toBe('ready'); // simulator merchant is verified; refreshed from remote
    expect(s.db.rows()).toHaveLength(1);
  });

  it('maps GET current fields to local state', () => {
    const base = {
      connection_id: 'c1', environment: 'sandbox', installation_reference: 'i', tenant_reference: 't',
      merchant: { merchant_id: 'm1', display_name: 'Acme', country: 'US', supported_currencies: ['USD'] },
      status: 'pending_verification', verification_state: 'pending', pending_requirements: ['bank_account'],
      grants: ['connections:read'],
      enabled_capabilities: { ach_debit: true, card: false, autopay: false, delegated_delivery: false, pdf_transfer: false, refunds: false },
      active_terms_reference: { terms_id: 'terms_1', version: '2026-01', accepted_at: '2026-01-01T00:00:00Z' },
      health: { status: 'healthy', last_sync_at: '2026-12-01T00:00:00Z', degraded_reason: null },
      writer_generation: 1, console_url: 'https://console.example/', created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z', revoked_at: null,
    } as any;
    const patch = mapConnectionCurrentToPatch(base, { flow: { state: 'none', expires_at: null } });
    expect(patch.status).toBe('pending_requirements');
    expect(patch.terms_ref).toBe('terms_1');
    expect(patch.health).toBe('healthy');
    expect(patch.last_sync_at?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(patch.grants).toEqual({ granted: ['connections:read'] });
    expect(patch.capabilities).toMatchObject({
      enabled: { ach_debit: true },
      merchant: { display_name: 'Acme' },
      verification_state: 'pending',
      pending_requirements: ['bank_account'],
      terms: { version: '2026-01' },
      flow: { state: 'none' },
    });
    const m = (over: object) => mapConnectionCurrentToPatch({ ...base, ...over }, {}).status;
    expect(m({ status: 'active', verification_state: 'verified', pending_requirements: [] })).toBe('ready');
    expect(m({ status: 'restricted', verification_state: 'restricted' })).toBe('restricted');
    expect(m({ status: 'active', verification_state: 'verified', pending_requirements: [], health: { ...base.health, status: 'disconnected' } })).toBe('offline');
    expect(m({ status: 'revoked', verification_state: 'verified', pending_requirements: [] })).toBe('disconnected');
  });

  it('refreshes expired tokens (proactively and on 401) and saves rotated tokens', async () => {
    const s = build();
    await connect(s);
    const row = s.db.rows()[0];
    const name = algaPayCredentialsSecretName(row.connection_id);
    const original = JSON.parse((await s.secrets.secrets.get(TENANT_A, name))!) as ConnectionCredentials;

    // Proactive: service clock follows the simulator past token expiry.
    host.clock.advance('2h');
    await s.service.refreshState(TENANT_A);
    const rotated = JSON.parse((await s.secrets.secrets.get(TENANT_A, name))!) as ConnectionCredentials;
    expect(rotated.access_token).not.toBe(original.access_token);
    expect(rotated.refresh_token).toBeTruthy();

    // Reactive: service believes the token is fresh, simulator says 401.
    pinnedNow = new Date(host.clock.now().getTime());
    host.clock.advance('2h');
    await s.service.refreshState(TENANT_A);
    const rotated2 = JSON.parse((await s.secrets.secrets.get(TENANT_A, name))!) as ConnectionCredentials;
    expect(rotated2.access_token).not.toBe(rotated.access_token);
    expect(JSON.stringify(s.db.writes)).not.toContain(rotated2.access_token);
  });

  it('restricted state refuses attempts but allows status and reauthorize', async () => {
    const s = build();
    await connect(s);
    const row = s.db.rows()[0];
    await s.db.store.transaction(TENANT_A, (tx) => tx.update(TENANT_A, row.connection_id, { status: 'restricted' }));
    await expect(assertAlgaPayConnectionUsable(s.db.store, TENANT_A)).rejects.toMatchObject({ code: 'connection_unusable' });
    const status = await s.service.getStatus(TENANT_A);
    expect(status?.status).toBe('restricted');
    expect(status?.canReauthorize).toBe(true);
    const re = await s.service.reauthorize(TENANT_A);
    expect(re.approval.approvalUrl).toMatch(/^https?:\/\//);
    expect(await handleOf(s, TENANT_A)).toBeTruthy();
    // the exchange of the reauthorization is also once-only via the handle
    await control('algapay/actions/approve-onboarding', { pollHandle: await handleOf(s, TENANT_A) });
    await s.service.poll(TENANT_A);
    await expect(assertAlgaPayConnectionUsable(s.db.store, TENANT_A)).resolves.toMatchObject({ status: 'ready' });
  });

  it('revoke deletes secrets, the guard refuses, and only the connection row changes', async () => {
    const s = build();
    await connect(s);
    const row = s.db.rows()[0];
    await expect(assertAlgaPayConnectionUsable(s.db.store, TENANT_A)).resolves.toBeTruthy();
    const view = await s.service.revoke(TENANT_A);
    expect(view.status).toBe('disconnected');
    expect(view.revokedAt).toBeTruthy();
    expect(view.remoteRevokePending).toBe(false);
    expect(await s.secrets.secrets.get(TENANT_A, algaPayCredentialsSecretName(row.connection_id))).toBeUndefined();
    expect(await s.secrets.secrets.get(TENANT_A, algaPayPollHandleSecretName(row.connection_id))).toBeUndefined();
    await expect(assertAlgaPayConnectionUsable(s.db.store, TENANT_A)).rejects.toBeInstanceOf(AlgaPayConnectionError);
    expect(s.db.rows()).toHaveLength(1); // row kept, never deleted
  });

  it('a failed remote revoke still cuts local access and records the pending remote revoke', async () => {
    const s = build({
      fetch: async (input, init) => {
        if (String(input).includes('/revoke')) throw new TypeError('network down');
        return fetch(input, init);
      },
    });
    await connect(s);
    const row = s.db.rows()[0];
    const view = await s.service.revoke(TENANT_A);
    expect(view.status).toBe('disconnected');
    expect(view.remoteRevokePending).toBe(true);
    expect(await s.secrets.secrets.get(TENANT_A, algaPayCredentialsSecretName(row.connection_id))).toBeUndefined();
    await expect(assertAlgaPayConnectionUsable(s.db.store, TENANT_A)).rejects.toMatchObject({ code: 'connection_unusable' });
  });

  it('reconnecting after revoke starts a new row and keeps the revoked one', async () => {
    const s = build();
    await connect(s);
    await s.service.revoke(TENANT_A);
    const again = await s.service.start(TENANT_A);
    expect(again.approval).not.toBeNull();
    expect(s.db.rows()).toHaveLength(2);
    expect(s.db.rows().filter((r) => r.status === 'disconnected')).toHaveLength(1);
  });

  it('keeps tenants apart: another tenant cannot read or change a connection', async () => {
    const s = build();
    await connect(s, TENANT_A);
    const idA = s.db.rows()[0].connection_id;
    expect(await s.service.getStatus(TENANT_B, idA)).toBeNull();
    await expect(s.service.revoke(TENANT_B, idA)).rejects.toMatchObject({ code: 'not_found' });
    await expect(s.service.poll(TENANT_B, idA)).rejects.toMatchObject({ code: 'not_found' });
    expect((await s.service.getStatus(TENANT_A, idA))?.status).toBe('ready');
  });

  it('guard refuses when no connection exists', async () => {
    const s = build();
    await expect(s.service.assertUsable(TENANT_A)).rejects.toMatchObject({ code: 'not_connected' });
  });
});
