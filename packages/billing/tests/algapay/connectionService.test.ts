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
  toConnectionView,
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

  describe('retryable remote revoke', () => {
    const credName = (s: ReturnType<typeof build>) => algaPayCredentialsSecretName(s.db.rows()[0].connection_id);
    /** Network failure on the revoke call only, until `heal()`. */
    function flaky() {
      let down = true;
      const s = build({
        fetch: async (input, init) => {
          if (down && String(input).includes('/revoke')) throw new TypeError('network down');
          return fetch(input, init);
        },
      });
      return { s, heal: () => { down = false; } };
    }

    it('a failed remote revoke cuts local access, keeps the credentials and stays pending', async () => {
      const { s } = flaky();
      await connect(s);
      const view = await s.service.revoke(TENANT_A);
      expect(view.status).toBe('disconnected');
      expect(view.remoteRevokePending).toBe(true);
      expect(s.db.rows()[0]).toMatchObject({ status: 'disconnected', health: 'revoked' });
      expect(s.db.rows()[0].revoked_at).toBeTruthy();
      expect(await s.secrets.secrets.get(TENANT_A, credName(s))).toBeDefined();
      expect(await s.secrets.secrets.get(TENANT_A, algaPayPollHandleSecretName(s.db.rows()[0].connection_id))).toBeUndefined();
      await expect(assertAlgaPayConnectionUsable(s.db.store, TENANT_A)).rejects.toMatchObject({ code: 'connection_unusable' });
      expect(s.db.rows()[0].capabilities.remote_revoke_pending).toMatchObject({ reason: 'remote_revoke_failed' });
      expect(s.db.rows()[0].capabilities.remote_revoke_pending?.recorded_at).toBeTruthy();
    });

    it('the remote revoke fails, then a retry succeeds: credentials removed, pending cleared', async () => {
      const { s, heal } = flaky();
      await connect(s);
      await s.service.revoke(TENANT_A);
      expect((await s.service.retryRemoteRevoke(TENANT_A)).remoteRevokePending).toBe(true); // still down
      heal();
      const view = await s.service.retryRemoteRevoke(TENANT_A);
      expect(view.remoteRevokePending).toBe(false);
      expect(view.status).toBe('disconnected');
      expect(await s.secrets.secrets.get(TENANT_A, credName(s))).toBeUndefined();
      expect((await control('algapay/actions/revoke-connection', { connectionId: s.db.rows()[0].capabilities.remote_connection_id })).connection.status).toBe('revoked');
    });

    it('calling revoke again on a disconnected row with a pending remote revoke retries it', async () => {
      const { s, heal } = flaky();
      await connect(s);
      await s.service.revoke(TENANT_A);
      heal();
      const view = await s.service.revoke(TENANT_A);
      expect(view.remoteRevokePending).toBe(false);
      expect(await s.secrets.secrets.get(TENANT_A, credName(s))).toBeUndefined();
    });

    it('a retry with nothing pending does nothing, and is idempotent', async () => {
      const s = build();
      await connect(s);
      const before = s.db.rows()[0];
      expect((await s.service.retryRemoteRevoke(TENANT_A)).status).toBe('ready'); // not disconnected: untouched
      expect(s.db.rows()[0]).toEqual(before);
      await s.service.revoke(TENANT_A);
      const once = await s.service.retryRemoteRevoke(TENANT_A);
      const twice = await s.service.retryRemoteRevoke(TENANT_A);
      expect(twice).toEqual(once);
      expect(twice.remoteRevokePending).toBe(false);
    });

    it('a crash after the local cut (before the remote step) is finished by a retry', async () => {
      const s = build();
      await connect(s);
      const id = s.db.rows()[0].connection_id;
      const real = s.secrets.secrets;
      // First read of the credentials (local cut) passes; the next one (start of the remote step) throws.
      let reads = 0;
      const crashing = { ...real, get: async (t: string, n: string) => {
        if (n === algaPayCredentialsSecretName(id) && ++reads === 2) throw new Error('process aborted');
        return real.get(t, n);
      } };
      (s.service as any).deps.secrets = crashing;
      await expect(s.service.revoke(TENANT_A)).rejects.toThrow('process aborted');
      expect(s.db.rows()[0]).toMatchObject({ status: 'disconnected', health: 'revoked' });
      expect(s.db.rows()[0].capabilities.remote_revoke_pending).toBeTruthy();
      expect(await real.get(TENANT_A, algaPayCredentialsSecretName(id))).toBeDefined();
      const view = await s.service.retryRemoteRevoke(TENANT_A, id);
      expect(view.remoteRevokePending).toBe(false);
      expect(await real.get(TENANT_A, algaPayCredentialsSecretName(id))).toBeUndefined();
    });

    it('if deleting the credentials fails after the remote revoke, pending stays set and a retry finishes', async () => {
      const s = build();
      await connect(s);
      const id = s.db.rows()[0].connection_id;
      const real = s.secrets.secrets;
      let failDelete = true;
      (s.service as any).deps.secrets = { ...real, delete: async (t: string, n: string) => {
        if (failDelete && n === algaPayCredentialsSecretName(id)) throw new Error('secret store down');
        return real.delete(t, n);
      } };
      await expect(s.service.revoke(TENANT_A)).rejects.toThrow('secret store down');
      expect(s.db.rows()[0].capabilities.remote_revoke_pending).toBeTruthy(); // not cleared before the deletion
      expect((await s.service.getStatus(TENANT_A, id))?.remoteRevokePending).toBe(true);
      failDelete = false;
      // The remote side is already revoked now: the retry treats that as success and finishes cleanup.
      const view = await s.service.retryRemoteRevoke(TENANT_A, id);
      expect(view.remoteRevokePending).toBe(false);
      expect(await real.get(TENANT_A, algaPayCredentialsSecretName(id))).toBeUndefined();
    });

    it('pending cleared by an earlier attempt that already deleted the credentials: retry just clears the flag', async () => {
      const { s } = flaky();
      await connect(s);
      await s.service.revoke(TENANT_A);
      await s.secrets.secrets.delete(TENANT_A, credName(s));
      expect((await s.service.retryRemoteRevoke(TENANT_A)).remoteRevokePending).toBe(false);
    });

    it('while disconnected the credentials cannot be used for refresh, status, reauthorize, poll or the guard', async () => {
      const { s } = flaky();
      await connect(s);
      const id = s.db.rows()[0].connection_id;
      await s.service.revoke(TENANT_A);
      expect(await s.secrets.secrets.get(TENANT_A, credName(s))).toBeDefined();
      const requests: string[] = [];
      const spy = build({ fetch: async (input, init) => { requests.push(String(input)); return fetch(input, init); } });
      // Reuse the disconnected row and the stored credentials with a service that records every request.
      (spy.service as any).deps.store = s.db.store;
      (spy.service as any).deps.secrets = s.secrets.secrets;
      const before = JSON.stringify(s.db.rows()[0].capabilities);
      expect((await spy.service.refreshState(TENANT_A, id)).status).toBe('disconnected');
      await expect(spy.service.reauthorize(TENANT_A, id)).rejects.toMatchObject({ code: 'invalid_state' });
      expect((await spy.service.poll(TENANT_A, id)).status).toBe('disconnected');
      expect((await spy.service.getStatus(TENANT_A, id))?.usable).toBe(false);
      await expect(spy.service.assertUsable(TENANT_A)).rejects.toMatchObject({ code: 'connection_unusable' });
      expect(requests).toEqual([]);
      expect(JSON.stringify(s.db.rows()[0].capabilities)).toBe(before);
      // The general credential path itself refuses a disconnected row, whatever the caller.
      await expect(
        (spy.service as any).withCredentials(s.db.rows()[0], (spy.service as any).persistedHolder(TENANT_A, id), async () => 'x'),
      ).rejects.toMatchObject({ code: 'connection_unusable' });
      // And the remote-revoke path refuses a row with nothing pending.
      await expect(
        (spy.service as any).withCredentialsForRemoteRevoke({ ...s.db.rows()[0], capabilities: {} }, async () => 'x'),
      ).rejects.toMatchObject({ code: 'invalid_state' });
    });

    it('treats "already revoked" (remote revoked first) as success', async () => {
      const { s, heal } = flaky();
      await connect(s);
      const row = s.db.rows()[0];
      await s.service.revoke(TENANT_A);
      await control('algapay/actions/revoke-connection', { connectionId: row.capabilities.remote_connection_id });
      heal();
      const view = await s.service.retryRemoteRevoke(TENANT_A);
      expect(view.remoteRevokePending).toBe(false);
      expect(await s.secrets.secrets.get(TENANT_A, credName(s))).toBeUndefined();
    });

    it('keeps credentials when a refresh sees the remote disconnect while a revoke is pending', async () => {
      const s = build();
      await connect(s);
      const id = s.db.rows()[0].connection_id;
      // Simulate the status/poll cleanup path on a row that still has a pending remote revoke.
      const row = { ...s.db.rows()[0], capabilities: { ...s.db.rows()[0].capabilities, remote_revoke_pending: { reason: 'x', recorded_at: 'y' } } };
      await (s.service as any).cleanupAfterRemoteDisconnect(TENANT_A, row);
      expect(await s.secrets.secrets.get(TENANT_A, algaPayCredentialsSecretName(id))).toBeDefined();
      await (s.service as any).cleanupAfterRemoteDisconnect(TENANT_A, { ...row, capabilities: {} });
      expect(await s.secrets.secrets.get(TENANT_A, algaPayCredentialsSecretName(id))).toBeUndefined();
    });

    it('tenant isolation: a retry from tenant B cannot touch tenant A row or secrets', async () => {
      const { s, heal } = flaky();
      await connect(s, TENANT_A);
      const id = s.db.rows()[0].connection_id;
      await s.service.revoke(TENANT_A);
      heal();
      await expect(s.service.retryRemoteRevoke(TENANT_B, id)).rejects.toMatchObject({ code: 'not_found' });
      await expect(s.service.revoke(TENANT_B, id)).rejects.toMatchObject({ code: 'not_found' });
      expect((await s.service.getStatus(TENANT_A, id))?.remoteRevokePending).toBe(true);
      expect(await s.secrets.secrets.get(TENANT_A, algaPayCredentialsSecretName(id))).toBeDefined();
      expect(await s.secrets.secrets.get(TENANT_B, algaPayCredentialsSecretName(id))).toBeUndefined();
    });

    it('concurrent retries complete once and agree', async () => {
      const { s, heal } = flaky();
      await connect(s);
      await s.service.revoke(TENANT_A);
      heal();
      const [a, b, c] = await Promise.all([1, 2, 3].map(() => s.service.retryRemoteRevoke(TENANT_A)));
      for (const v of [a, b, c]) expect(v.remoteRevokePending).toBe(false);
      expect(await s.secrets.secrets.get(TENANT_A, credName(s))).toBeUndefined();
    });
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

  describe('fee schedule', () => {
    const wireFees = {
      version: '7', reference: 'fees_x_7', currency: 'USD', effective_at: '2026-12-01T00:00:00Z',
      card: { percentage_basis_points: 250, fixed_amount: 25 }, ach_debit: { flat_amount: 200 },
      return_fee: 1200, dispute_fee: 1800,
    };
    const baseCurrent = {
      connection_id: 'c1', environment: 'sandbox', installation_reference: 'i', tenant_reference: 't',
      merchant: { merchant_id: 'm1', display_name: 'Acme', country: 'US', supported_currencies: ['USD'] },
      status: 'active', verification_state: 'verified', pending_requirements: [], grants: [],
      enabled_capabilities: { ach_debit: true, card: true, autopay: false, delegated_delivery: false, pdf_transfer: false, refunds: false },
      active_terms_reference: { terms_id: 'terms_1', version: '2026-01', accepted_at: '2026-01-01T00:00:00Z' },
      health: { status: 'healthy', last_sync_at: '2026-12-01T00:00:00Z', degraded_reason: null },
      writer_generation: 1, console_url: 'https://console.example/', created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z', revoked_at: null,
    } as any;

    it('maps the wire schedule into stored state and the view; absent maps to null', () => {
      const patch = mapConnectionCurrentToPatch({ ...baseCurrent, fee_schedule: wireFees }, {});
      expect(patch.capabilities?.fee_schedule).toEqual(wireFees);
      const view = toConnectionView({ tenant: TENANT_A, connection_id: 'x', status: 'ready', health: 'healthy', grants: {}, capabilities: patch.capabilities!, revoked_at: null, last_sync_at: null } as any);
      expect(view.feeSchedule).toEqual({
        version: '7', reference: 'fees_x_7', currency: 'USD', effectiveAt: '2026-12-01T00:00:00Z',
        card: { percentageBasisPoints: 250, fixedAmount: 25 }, achDebit: { flatAmount: 200 },
        returnFee: 1200, disputeFee: 1800,
      });
      const none = mapConnectionCurrentToPatch(baseCurrent, { fee_schedule: wireFees });
      expect(none.capabilities?.fee_schedule).toBeNull();
      expect(toConnectionView({ ...({} as any), capabilities: none.capabilities!, grants: {} }).feeSchedule).toBeNull();
    });

    it('is null before approval and present after', async () => {
      const s = build();
      const started = await s.service.start(TENANT_A);
      expect(started.view.feeSchedule).toBeNull();
      expect((await s.service.poll(TENANT_A)).feeSchedule).toBeNull(); // still pending approval
      await control('algapay/actions/approve-onboarding', { pollHandle: await handleOf(s, TENANT_A) });
      const approved = await s.service.poll(TENANT_A);
      expect(approved.feeSchedule).toMatchObject({
        currency: 'USD', card: { percentageBasisPoints: 290, fixedAmount: 30 }, achDebit: { flatAmount: 250 },
        returnFee: 1500, disputeFee: 1500,
      });
    });

    it('the stored schedule refreshes after the emulator control API changes the rates', async () => {
      const s = build();
      const approved = await connect(s);
      const remoteId = s.db.rows()[0].capabilities.remote_connection_id;
      await control('algapay/actions/set-fee-schedule', { connectionId: remoteId, cardPercentageBasisPoints: 150, achFlatAmount: 125, disputeFee: 3000 });
      expect((await s.service.getStatus(TENANT_A))?.feeSchedule?.version).toBe(approved.feeSchedule?.version); // local read: unchanged
      const refreshed = await s.service.refreshState(TENANT_A);
      expect(refreshed.feeSchedule).toMatchObject({ card: { percentageBasisPoints: 150, fixedAmount: 30 }, achDebit: { flatAmount: 125 }, disputeFee: 3000 });
      expect(refreshed.feeSchedule?.version).not.toBe(approved.feeSchedule?.version);
      expect(s.db.rows()[0].capabilities.fee_schedule?.dispute_fee).toBe(3000);
    });
  });

  it('guard refuses when no connection exists', async () => {
    const s = build();
    await expect(s.service.assertUsable(TENANT_A)).rejects.toMatchObject({ code: 'not_connected' });
  });
});
