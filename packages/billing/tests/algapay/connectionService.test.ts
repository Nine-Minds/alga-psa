import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmulatorHost } from '../../../emulators/host/src/index';
import algapay from '../../../emulators/algapay/src/index';
import { HOSTED_TERMS, type AlgaPayEmulatorCore } from '../../../emulators/algapay/src/core';
import { ALGAPAY_V1_FIXTURES, AlgaPayClient, AlgaPayNotFoundError, type ConnectionCredentials } from '@alga-psa/shared/lib/algapay';
import {
  AlgaPayConnectionError,
  AlgaPayConnectionService,
  algaPayCredentialsSecretName,
  algaPayPollHandleSecretName,
  assertAlgaPayConnectionUsable,
  checkRevokeConfirmation,
  classifyRemoteRevokeFailure,
  MAX_TRANSIENT_REVOKE_ATTEMPTS,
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
  const saved = (await s.secrets.secrets.get(tenant, algaPayPollHandleSecretName(row.connection_id)))!;
  return saved.startsWith('{') ? (JSON.parse(saved) as { handle: string }).handle : saved;
}

async function connect(s: ReturnType<typeof build>, tenant = TENANT_A) {
  await s.service.start(tenant);
  await control('algapay/actions/approve-onboarding', { pollHandle: await handleOf(s, tenant) });
  return s.service.poll(tenant);
}

async function openHostedApproval(approvalUrl: string) {
  expect(new URL(approvalUrl).origin).toBe('http://127.0.0.1');
  const entry = new URL(new URL(approvalUrl).pathname, apiBaseUrl);
  const response = await fetch(entry, { redirect: 'manual' });
  const cookie = response.headers.get('set-cookie')!.split(';')[0];
  const location = response.headers.get('location');
  let url = location ? new URL(location, entry) : entry;
  const page = (suffix = url.search) => fetch(url.origin + url.pathname + suffix, {
    headers: { cookie },
  }).then(r => r.text());
  const post = async (action: string, fields: Record<string, string> = {}) => {
    const result = await fetch(url, {
      method: 'POST', headers: { cookie }, redirect: 'manual',
      body: new URLSearchParams({ browser: cookie.split('=')[1], action, ...fields }),
    });
    expect(result.status).toBe(303);
    url = new URL(result.headers.get('location')!, url);
  };
  const approve = async () => {
    const html = await page();
    const merchant = html.match(/name="merchant" value="([^"]+)"/)?.[1];
    const review = html.match(/name="review" value="([^"]+)"/)?.[1];
    if (!merchant || !review) throw new Error('Expected a hosted review.');
    await post('approve', { merchant, review, terms: HOSTED_TERMS.version });
  };
  const session = async () => (await page('?provider=1')).match(/name="providerSession" value="([^"]+)"/)?.[1];
  const continueToProvider = async () => {
    const status = await page('');
    const href = status.match(/id="sandbox-provider"[^>]*href="([^"]+)"/)?.[1];
    if (!href) throw new Error('Expected a provider retry link.');
    return fetch(new URL(href, url), { headers: { cookie } }).then(response => response.text());
  };
  return { page, post, approve, session, continueToProvider };
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [algapay], controlPort: 0, ports: { algapay: 0 }, seed: 7 });
  vi.stubEnv('ALGASIM_ALGAPAY_HOSTED_ORIGIN', 'http://127.0.0.1');
  const started = await host.start().finally(() => vi.unstubAllEnvs());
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

  it('resumes Billing verification for the same mapping and waits for authoritative readiness', async () => {
    const { service, db } = build();
    const initial = await service.start(TENANT_A);
    const original = await openHostedApproval(initial.approval!.approvalUrl);
    expect((await service.poll(TENANT_A)).status).toBe('pending_authorization');
    await original.post('create-account');
    await original.post('verify-identity');
    await original.post('confirm-business', { business: 'Billing Sandbox IT' });
    await original.approve();
    const interrupted = await original.session();
    expect(interrupted).toBeTruthy();

    const pending = await service.poll(TENANT_A);
    expect(pending).toMatchObject({
      status: 'pending_requirements', verificationState: 'unverified', usable: false,
      pendingRequirements: ['Complete provider verification'],
      merchant: { displayName: 'Billing Sandbox IT' },
      enabledCapabilities: { card: false, ach_debit: false, pdf_transfer: false },
    });
    const [mapping] = db.mappings();
    const [connection] = db.rows();

    const recovery = await service.reauthorize(TENANT_A, pending.connectionId);
    expect((await service.poll(TENANT_A)).flow.state).toBe('awaiting_approval');
    const resumed = await openHostedApproval(recovery.approval.approvalUrl);
    expect(await resumed.page()).toContain('Verify with the sandbox provider');
    const providerSession = await resumed.session();
    expect(providerSession).toBeTruthy();
    expect(providerSession).not.toBe(interrupted);
    await control('algapay/faults/lost-response/arm', { operation: 'POST /connections/exchange', mode: 'destroy' });
    await expect(service.poll(TENANT_A)).rejects.toBeDefined();
    expect(await service.poll(TENANT_A)).toMatchObject({
      status: 'pending_requirements', usable: false, flow: { state: 'none' },
      enabledCapabilities: { card: false, ach_debit: false },
    });

    await resumed.post('provider-review', { providerSession: providerSession! });
    expect(await resumed.page('')).toContain('Verification under review');
    expect(await service.refreshState(TENANT_A)).toMatchObject({
      status: 'pending_requirements', verificationState: 'pending', pendingRequirements: [], usable: false,
    });
    const core = host.instance('algapay').core as AlgaPayEmulatorCore;
    const source = [...core.onboardings.values()].find(record => !!record.hosted)!;
    await control('algapay/actions/resolve-hosted-verification', { onboardingId: source.onboarding_id, decision: 'restricted' });
    expect(await service.refreshState(TENANT_A)).toMatchObject({
      status: 'restricted', verificationState: 'restricted', usable: false,
      enabledCapabilities: { card: false, ach_debit: false },
    });

    const retry = await resumed.continueToProvider();
    expect(retry.includes('Verify with the sandbox provider')).toBe(true);
    const renewedSession = retry.match(/name="providerSession" value="([^"]+)"/)?.[1];
    expect(renewedSession).toBeTruthy();
    expect(renewedSession === providerSession).toBe(false);
    expect(await service.refreshState(TENANT_A)).toMatchObject({
      status: 'restricted', usable: false, enabledCapabilities: { card: false, ach_debit: false },
    });
    await resumed.post('provider-ready', { providerSession: renewedSession! });
    expect(await resumed.page('')).toContain('<strong>Refresh status</strong>');
    expect(await service.refreshState(TENANT_A)).toMatchObject({
      connectionId: pending.connectionId, status: 'ready', usable: true, merchant: pending.merchant,
      enabledCapabilities: { card: true, ach_debit: true, pdf_transfer: false },
    });
    expect(db.mappings()).toHaveLength(1);
    expect(db.mappings()[0]).toMatchObject({ ...mapping, updated_at: expect.any(Date) });
    expect(db.rows()).toHaveLength(1);
    expect(db.rows()[0]).toMatchObject({ connection_id: connection.connection_id, grants: connection.grants,
      capabilities: { remote_connection_id: connection.capabilities!.remote_connection_id,
        merchant: connection.capabilities!.merchant, terms: connection.capabilities!.terms,
        writer_generation: connection.capabilities!.writer_generation } });
    expect(core.scopes.size).toBe(1);
    expect([...core.onboardings.values()].filter(record => record.approved_merchant)).toHaveLength(1);
  });

  it('recovers the first committed exchange after its response is lost before credentials are saved', async () => {
    const s = build();
    const initial = await s.service.start(TENANT_A);
    const connectionId = initial.view.connectionId;
    const handle = await handleOf(s, TENANT_A);
    const browser = await openHostedApproval(initial.approval!.approvalUrl);
    await browser.post('create-account');
    await browser.post('verify-identity');
    await browser.post('confirm-business', { business: 'First Exchange Sandbox' });
    await browser.approve();

    const unrelatedClient = new AlgaPayClient({ environment: 'sandbox', baseUrl: apiBaseUrl });
    const unrelated = { poll_handle: handle, exchange_verifier: 'a'.repeat(43) };
    await expect(unrelatedClient.exchangeConnection(unrelated)).rejects.toMatchObject({ code: 'not_found' });
    await control('algapay/faults/lost-response/arm', { operation: 'POST /connections/exchange', mode: 'destroy' });
    await expect(s.service.poll(TENANT_A)).rejects.toBeDefined();
    const credentialsName = algaPayCredentialsSecretName(connectionId);
    expect(await s.secrets.secrets.get(TENANT_A, credentialsName)).toBeUndefined();
    expect(s.db.mappings()).toHaveLength(0);

    const core = host.instance('algapay').core as AlgaPayEmulatorCore;
    expect(core.scopes.size).toBe(1);
    const [committed] = [...core.scopes.values()].map(scope => structuredClone(scope.connection));
    await expect(unrelatedClient.exchangeConnection(unrelated)).rejects.toMatchObject({ code: 'not_found' });
    await expect(unrelatedClient.exchangeConnection({ poll_handle: handle })).rejects.toMatchObject({ code: 'not_found' });

    expect(await s.service.poll(TENANT_A)).toMatchObject({
      connectionId, merchant: { displayName: 'First Exchange Sandbox' }, flow: { state: 'none' },
    });
    expect(await s.secrets.secrets.get(TENANT_A, credentialsName)).toBeTruthy();
    expect(await s.secrets.secrets.get(TENANT_A, algaPayPollHandleSecretName(connectionId))).toBeUndefined();
    expect(s.db.rows()).toHaveLength(1);
    expect(s.db.rows()[0].capabilities?.remote_connection_id).toBe(committed.connection_id);
    expect(s.db.mappings()).toHaveLength(1);
    expect(s.db.mappings()[0].merchant_ref).toBe(committed.merchant.merchant_id);
    expect(core.scopes.size).toBe(1);
    expect(core.scopes.get(committed.connection_id)?.connection).toEqual(committed);
    const [onboarding] = [...core.onboardings.values()];
    expect(core.onboardings.size).toBe(1);
    expect(onboarding.hosted?.identityVerified).toBe(true);
    expect(onboarding.hosted?.consent?.version).toBe(HOSTED_TERMS.version);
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

    it('if deleting the credentials fails after confirmation, the confirmation stays persisted and a retry does cleanup only', async () => {
      const calls: string[] = [];
      const s = build({ fetch: async (input, init) => { if (String(input).includes('/revoke')) calls.push('revoke'); return fetch(input, init); } });
      await connect(s);
      const id = s.db.rows()[0].connection_id;
      const real = s.secrets.secrets;
      let failDelete = true;
      (s.service as any).deps.secrets = { ...real, delete: async (t: string, n: string) => {
        if (failDelete && n === algaPayCredentialsSecretName(id)) throw new Error('secret store down');
        return real.delete(t, n);
      } };
      const view = await s.service.revoke(TENANT_A);
      expect(calls).toEqual(['revoke']);
      expect(view).toMatchObject({ remoteRevokePending: true, remoteRevokeReason: 'cleanup_pending', remoteRevokeDetail: 'credential_cleanup_failed' });
      const caps = s.db.rows()[0].capabilities;
      expect(caps.remote_revoke_confirmation?.remote_revoked_at).toBeTruthy();
      expect(caps.remote_revoke_confirmation?.confirmed_at).toBeTruthy();
      expect(await real.get(TENANT_A, algaPayCredentialsSecretName(id))).toBeDefined();
      failDelete = false;
      const done = await s.service.retryRemoteRevoke(TENANT_A, id);
      expect(calls).toEqual(['revoke']); // no second remote call
      expect(done.remoteRevokePending).toBe(false);
      expect(await real.get(TENANT_A, algaPayCredentialsSecretName(id))).toBeUndefined();
      expect(s.db.rows()[0].capabilities.remote_revoke_confirmation).toBeTruthy(); // record outlives the pending state
    });

    it('pending with the credentials missing and no confirmation is NOT cleared: it needs reconciliation', async () => {
      const { s } = flaky();
      await connect(s);
      await s.service.revoke(TENANT_A);
      await s.secrets.secrets.delete(TENANT_A, credName(s));
      const view = await s.service.retryRemoteRevoke(TENANT_A);
      expect(view).toMatchObject({ remoteRevokePending: true, remoteRevokeReason: 'needs_reconciliation', remoteRevokeDetail: 'credentials_missing' });
      expect(s.db.rows()[0].capabilities.remote_revoke_pending).toBeTruthy();
      // And it stays that way on every retry.
      expect((await s.service.retryRemoteRevoke(TENANT_A)).remoteRevokePending).toBe(true);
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

    it('remote revoked first: the idempotent revoke returns 200 with the original revoked_at, which confirms', async () => {
      const { s, heal } = flaky();
      await connect(s);
      const row = s.db.rows()[0];
      await s.service.revoke(TENANT_A);
      const out = await control('algapay/actions/revoke-connection', { connectionId: row.capabilities.remote_connection_id });
      heal();
      const view = await s.service.retryRemoteRevoke(TENANT_A);
      expect(view.remoteRevokePending).toBe(false);
      expect(s.db.rows()[0].capabilities.remote_revoke_confirmation?.remote_revoked_at).toBe(out.connection.revoked_at);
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

  describe('strict remote revoke confirmation', () => {
    const credName = (s: ReturnType<typeof build>) => algaPayCredentialsSecretName(s.db.rows()[0].connection_id);
    const pendingOf = (s: ReturnType<typeof build>) => s.db.rows()[0].capabilities.remote_revoke_pending;
    const REVOKE = 'POST /connections/current/revoke';

    /** Records every revoke request's key and body. */
    function spied(extra?: (input: any, init: any) => Promise<Response> | null) {
      const seen: Array<{ key: string | null; body: string }> = [];
      const s = build({
        fetch: async (input, init) => {
          if (String(input).includes('/revoke')) {
            seen.push({ key: new Headers(init?.headers).get('idempotency-key'), body: String(init?.body) });
          }
          const handled = String(input).includes('/revoke') ? await extra?.(input, init) : null;
          return handled ?? fetch(input, init);
        },
      });
      return { s, seen };
    }

    async function expectKeptPending(s: ReturnType<typeof build>, reason: string, detail: string) {
      expect(s.db.rows()[0]).toMatchObject({ status: 'disconnected', health: 'revoked' });
      expect(s.db.rows()[0].revoked_at).toBeTruthy();
      expect(pendingOf(s)).toMatchObject({ reason, detail });
      expect(s.db.rows()[0].capabilities.remote_revoke_confirmation ?? null).toBeNull();
      expect(await s.secrets.secrets.get(TENANT_A, credName(s))).toBeDefined();
      expect(await s.service.getStatus(TENANT_A)).toMatchObject({ remoteRevokePending: true, remoteRevokeReason: reason, remoteRevokeDetail: detail });
    }

    it('persists the intent (one key, exact body) at the local cut', async () => {
      const { s, seen } = spied(async () => { throw new TypeError('down'); });
      await connect(s);
      await s.service.revoke(TENANT_A, undefined, 'Because', 'actor_opaque_1');
      expect(pendingOf(s)).toMatchObject({
        reason: 'remote_revoke_failed', detail: 'transport_failure',
        request: { reason: 'Because', initiator_reference: 'actor_opaque_1' },
      });
      expect(pendingOf(s)?.idempotency_key).toMatch(/^idem_revoke_/);
      // revoke() / retryRemoteRevoke() / the retry action all send the same key and body.
      await s.service.retryRemoteRevoke(TENANT_A);
      await s.service.revoke(TENANT_A);
      expect(new Set(seen.map((r) => r.key)).size).toBe(1);
      expect(new Set(seen.map((r) => r.body)).size).toBe(1);
      expect(JSON.parse(seen[0].body)).toEqual({ reason: 'Because', initiator_reference: 'actor_opaque_1' });
      expect(seen.length).toBeGreaterThanOrEqual(3);
    });

    it('lost response: the retry replays the same key and body, gets the ORIGINAL revoked_at, confirms and cleans up', async () => {
      const { s, seen } = spied();
      await connect(s);
      await control('algapay/faults/lost-response/arm', { operation: REVOKE, mode: 'destroy' });
      const first = await s.service.revoke(TENANT_A);
      expect(first).toMatchObject({ remoteRevokePending: true, remoteRevokeReason: 'remote_revoke_failed' });
      host.clock.advance('5m'); // a re-applied revoke would get a new timestamp (still inside the token lifetime)
      const view = await s.service.retryRemoteRevoke(TENANT_A);
      expect(view.remoteRevokePending).toBe(false);
      expect(seen).toHaveLength(2);
      expect(seen[1]).toEqual(seen[0]);
      const confirmation = s.db.rows()[0].capabilities.remote_revoke_confirmation!;
      expect(new Date(confirmation.remote_revoked_at).getTime()).toBeLessThan(host.clock.now().getTime() - 4 * 60_000);
      expect(await s.secrets.secrets.get(TENANT_A, credName(s))).toBeUndefined();
    });

    it('expired token and a 404 from refresh: not confirmed, credentials kept, reason recorded', async () => {
      const s = build();
      await connect(s);
      host.clock.advance('2h');
      await control('algapay/faults/operation-fault/arm', { operation: 'POST /connections/credentials/refresh', status: 404 });
      const view = await s.service.revoke(TENANT_A);
      expect(view.remoteRevokePending).toBe(true);
      await expectKeptPending(s, 'needs_reconciliation', 'refresh_failed');
    });

    it.each([
      ['404', { status: 404 }, 'remote_not_found'],
      ['403 connection_revoked', { status: 403, code: 'connection_revoked' }, 'remote_refused_connection_revoked'],
      ['409 connection_revoked', { status: 409, code: 'connection_revoked' }, 'remote_refused_connection_revoked'],
    ])('a %s from the revoke call is not confirmation', async (_name, fault, detail) => {
      const s = build();
      await connect(s);
      await control('algapay/faults/operation-fault/arm', { operation: REVOKE, ...fault });
      const view = await s.service.revoke(TENANT_A);
      expect(view.remoteRevokePending).toBe(true);
      await expectKeptPending(s, 'needs_reconciliation', detail);
    });

    it.each([
      ['wrong_connection_id', 'connection_id_mismatch'],
      ['wrong_environment', 'environment_mismatch'],
      ['not_revoked', 'not_revoked'],
      ['malformed', 'malformed_response'],
    ])('a 200 with anomaly %s is not confirmed; a clean replay with the same key then confirms', async (kind, detail) => {
      const { s, seen } = spied();
      await connect(s);
      await control('algapay/faults/revoke-response-anomaly/arm', { kind });
      const view = await s.service.revoke(TENANT_A);
      expect(view.remoteRevokePending).toBe(true);
      await expectKeptPending(s, 'needs_reconciliation', detail);
      const done = await s.service.retryRemoteRevoke(TENANT_A);
      expect(done.remoteRevokePending).toBe(false);
      expect(seen[1]).toEqual(seen[0]);
    });

    it('5xx and network failures are transient, not reconciliation', async () => {
      const s = build();
      await connect(s);
      await control('algapay/faults/operation-fault/arm', { operation: REVOKE, status: 503 });
      await s.service.revoke(TENANT_A);
      await expectKeptPending(s, 'remote_revoke_failed', 'remote_unavailable');
    });

    it('the confirmation predicate (fixtures): only the revoked 200 for this connection confirms', () => {
      const f = ALGAPAY_V1_FIXTURES.connections;
      const row = {
        tenant_ref: f.revokeResponse.connection.tenant_reference,
        installation_ref: f.revokeResponse.connection.installation_reference,
        capabilities: { remote_connection_id: f.revokeResponse.connection.connection_id },
      } as any;
      expect(checkRevokeConfirmation(row, 'sandbox', f.revokeResponse)).toBeNull();
      expect(checkRevokeConfirmation(row, 'sandbox', f.revokeAlreadyRevokedResponse)).toBeNull();
      expect(checkRevokeConfirmation(row, 'sandbox', f.revokeNotRevokedResponse)).toBe('not_revoked');
      expect(checkRevokeConfirmation(row, 'sandbox', f.revokeMismatchedConnectionResponse)).toBe('connection_id_mismatch');
      expect(checkRevokeConfirmation(row, 'live', f.revokeResponse)).toBe('environment_mismatch');
      expect(checkRevokeConfirmation({ ...row, tenant_ref: 'other' }, 'sandbox', f.revokeResponse)).toBe('identity_mismatch');
      expect(checkRevokeConfirmation({ ...row, installation_ref: 'other' }, 'sandbox', f.revokeResponse)).toBe('identity_mismatch');
      expect(checkRevokeConfirmation({ ...row, capabilities: {} }, 'sandbox', f.revokeResponse)).toBe('connection_id_mismatch');
      const noTime = { connection: { ...f.revokeResponse.connection, revoked_at: null } };
      expect(checkRevokeConfirmation(row, 'sandbox', noTime)).toBe('invalid_revoked_at');
      const badTime = { connection: { ...f.revokeResponse.connection, revoked_at: 'not a date' } };
      expect(checkRevokeConfirmation(row, 'sandbox', badTime)).toBe('invalid_revoked_at');
    });

    it('a 404 is never classified as success', () => {
      expect(classifyRemoteRevokeFailure(new AlgaPayNotFoundError({ status: 404, code: 'not_found', message: 'x' } as any))).toMatchObject({ reason: 'needs_reconciliation' });
    });

    it('a row cut by the old code (no stored key) gets a key persisted BEFORE the remote call, reused by later replays', async () => {
      const { s, seen } = spied(async () => { throw new TypeError('down'); });
      await connect(s);
      await s.service.revoke(TENANT_A);
      // Make it look like an old row: no key, no request, only the reason text.
      await s.db.store.transaction(TENANT_A, (tx) => tx.update(TENANT_A, s.db.rows()[0].connection_id, {
        capabilities: { ...s.db.rows()[0].capabilities, remote_revoke_pending: { reason: 'remote_revoke_failed', recorded_at: 'x', revoke_reason: 'Old reason' } },
      }));
      await s.service.retryRemoteRevoke(TENANT_A);
      const key = pendingOf(s)?.idempotency_key;
      expect(key).toMatch(/^idem_revoke_/);
      expect(seen.at(-1)?.key).toBe(key);
      expect(JSON.parse(seen.at(-1)!.body)).toEqual({ reason: 'Old reason' });
      await s.service.retryRemoteRevoke(TENANT_A);
      expect(seen.at(-1)?.key).toBe(key);
    });

    it('concurrent and double retries use one key and have no double effect', async () => {
      const { s, seen } = spied(async (input, init) => {
        if (String(input).includes('/revoke') && seen.length === 1) throw new TypeError('down');
        return null as any;
      });
      await connect(s);
      await s.service.revoke(TENANT_A); // first attempt fails
      await Promise.all([1, 2, 3, 4].map(() => s.service.retryRemoteRevoke(TENANT_A)));
      expect(new Set(seen.map((r) => r.key)).size).toBe(1);
      expect(seen).toHaveLength(2); // one failed attempt, one confirmed; the rest saw it confirmed/cleared
      expect(s.db.rows()[0].capabilities.remote_revoke_pending ?? null).toBeNull();
    });

    /** Real emulator answer with the 200 body rewritten. */
    const tamper = (edit: (body: any) => void) => async (input: any, init: any) => {
      const res = await fetch(input, init);
      const body = await res.json();
      edit(body);
      return new Response(JSON.stringify(body), { status: res.status, headers: { 'content-type': 'application/json' } });
    };

    it('restart: a new service instance replays the persisted intent after a lost response; one revocation, same timestamp', async () => {
      const { s, seen } = spied();
      await connect(s);
      await control('algapay/faults/lost-response/arm', { operation: REVOKE, mode: 'destroy' });
      await s.service.revoke(TENANT_A);
      const restarted = new AlgaPayConnectionService({ ...(s.service as any).deps });
      host.clock.advance('5m');
      expect((await restarted.retryRemoteRevoke(TENANT_A)).remoteRevokePending).toBe(false);
      expect(seen[1]).toEqual(seen[0]);
      const remote = (await (await fetch(`${controlUrl}/control/algapay/state/connections`)).json() as any).result;
      expect(s.db.rows()[0].capabilities.remote_revoke_confirmation?.remote_revoked_at).toBe(remote[0].revoked_at);
    });

    it('a refresh 404 before any revoke request: no revoke is sent, access stays blocked, nothing is deleted', async () => {
      const { s, seen } = spied();
      await connect(s);
      host.clock.advance('2h');
      await control('algapay/faults/operation-fault/arm', { operation: 'POST /connections/credentials/refresh', status: 404 });
      await s.service.revoke(TENANT_A);
      expect(seen).toHaveLength(0);
      await expectKeptPending(s, 'needs_reconciliation', 'refresh_failed');
      await expect(assertAlgaPayConnectionUsable(s.db.store, TENANT_A)).rejects.toMatchObject({ code: 'connection_unusable' });
    });

    it('a timeout leaves the revoke pending and keeps the credentials', async () => {
      const { s } = spied(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); });
      await connect(s);
      await s.service.revoke(TENANT_A);
      await expectKeptPending(s, 'remote_revoke_failed', 'transport_failure');
    });

    it('a wrong tenant or installation binding in the 200 is not confirmed', async () => {
      for (const field of ['tenant_reference', 'installation_reference']) {
        await host.reset('algapay');
        const { s } = spied(tamper((b) => { b.connection[field] = 'someone_else'; }));
        await connect(s);
        await s.service.revoke(TENANT_A);
        await expectKeptPending(s, 'needs_reconciliation', 'identity_mismatch');
      }
    });

    it('a revoked 200 without a timestamp is not confirmed', async () => {
      const { s } = spied(tamper((b) => { b.connection.revoked_at = null; }));
      await connect(s);
      await s.service.revoke(TENANT_A);
      await expectKeptPending(s, 'needs_reconciliation', 'invalid_revoked_at');
    });

    it('the retry never aims at another connection than the one recorded at the cut', async () => {
      const { s, seen } = spied();
      await connect(s);
      await control('algapay/faults/operation-fault/arm', { operation: REVOKE, status: 503 });
      await s.service.revoke(TENANT_A);
      expect(pendingOf(s)?.target_connection_id).toBe(s.db.rows()[0].capabilities.remote_connection_id);
      await s.db.store.transaction(TENANT_A, (tx) => tx.update(TENANT_A, s.db.rows()[0].connection_id, {
        capabilities: { ...s.db.rows()[0].capabilities, remote_revoke_pending: { ...pendingOf(s)!, target_connection_id: 'conn_replacement' } },
      }));
      await s.service.retryRemoteRevoke(TENANT_A);
      await expectKeptPending(s, 'needs_reconciliation', 'connection_id_mismatch');
      expect(seen.length).toBe(2);
    });

    it('exhausted transient retries surface the pending revoke for reconciliation, still pending with credentials', async () => {
      const { s, seen } = spied(async () => { throw new TypeError('down'); });
      await connect(s);
      await s.service.revoke(TENANT_A);
      for (let i = 1; i < MAX_TRANSIENT_REVOKE_ATTEMPTS; i++) await s.service.retryRemoteRevoke(TENANT_A);
      await expectKeptPending(s, 'needs_reconciliation', 'retries_exhausted');
      expect(new Set(seen.map((r) => r.key)).size).toBe(1);
    });

    it('interrupted cleanup after the secret was already deleted: the saved confirmation completes it with no remote call', async () => {
      const { s, seen } = spied();
      await connect(s);
      const id = s.db.rows()[0].connection_id;
      const real = s.secrets.secrets;
      (s.service as any).deps.secrets = { ...real, delete: async (t: string, n: string) => {
        if (n === algaPayCredentialsSecretName(id)) { await real.delete(t, n); throw new Error('died after deleting'); }
        return real.delete(t, n);
      } };
      const view = await s.service.revoke(TENANT_A);
      expect(view.remoteRevokeReason).toBe('cleanup_pending');
      expect(await real.get(TENANT_A, algaPayCredentialsSecretName(id))).toBeUndefined();
      (s.service as any).deps.secrets = real;
      expect((await s.service.retryRemoteRevoke(TENANT_A)).remoteRevokePending).toBe(false);
      expect(seen).toHaveLength(1);
    });

    it('revoking one connection leaves another tenant\'s connection untouched', async () => {
      const s = build();
      await connect(s, TENANT_A);
      await connect(s, TENANT_B);
      const before = JSON.stringify(s.db.rows().find((r) => r.tenant === TENANT_B));
      await s.service.revoke(TENANT_A);
      expect(JSON.stringify(s.db.rows().find((r) => r.tenant === TENANT_B))).toBe(before);
      await expect(assertAlgaPayConnectionUsable(s.db.store, TENANT_B)).resolves.toMatchObject({ status: 'ready' });
      const idB = s.db.rows().find((r) => r.tenant === TENANT_B)!.connection_id;
      expect(await s.secrets.secrets.get(TENANT_B, algaPayCredentialsSecretName(idB))).toBeDefined();
    });

    it('a confirmed revoke makes no further remote calls', async () => {
      const { s, seen } = spied();
      await connect(s);
      await s.service.revoke(TENANT_A);
      await s.service.retryRemoteRevoke(TENANT_A);
      await s.service.revoke(TENANT_A);
      expect(seen).toHaveLength(1);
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

  it('reconnecting while a revoke is unconfirmed replays it first and refuses if it stays pending; the pending row stays visible', async () => {
    const s = build();
    await connect(s);
    const REVOKE = 'POST /connections/current/revoke';
    // One 503 for the revoke itself, one for the replay that start() makes before refusing.
    await control('algapay/faults/operation-fault/arm', { operation: REVOKE, status: 503, remaining: 2 });
    await s.service.revoke(TENANT_A);
    const pendingId = s.db.rows()[0].connection_id;

    await expect(s.service.start(TENANT_A)).rejects.toMatchObject({ code: 'remote_revoke_pending' });
    expect(s.db.rows()).toHaveLength(1);
    expect(s.db.rows()[0].capabilities.remote_revoke_pending).toMatchObject({ reason: 'remote_revoke_failed', attempts: 2 });
    expect(await s.secrets.secrets.get(TENANT_A, algaPayCredentialsSecretName(pendingId))).toBeDefined();
    expect(await s.service.getStatus(TENANT_A)).toMatchObject({ connectionId: pendingId, remoteRevokePending: true });

    // AlgaPay is back: start() replays the stored intent, which confirms, then starts a new connection.
    const again = await s.service.start(TENANT_A);
    expect(again.approval).not.toBeNull();
    expect(s.db.rows()).toHaveLength(2);
    const old = s.db.rows().find((r) => r.connection_id === pendingId)!;
    expect(old.capabilities.remote_revoke_pending ?? null).toBeNull();
    expect(old.capabilities.remote_revoke_confirmation?.remote_revoked_at).toBeTruthy();
    expect(await s.secrets.secrets.get(TENANT_A, algaPayCredentialsSecretName(pendingId))).toBeUndefined();
  });

  it('reconnecting is refused while a revoke needs reconciliation; a retry with no id still reaches the pending row', async () => {
    const s = build();
    await connect(s);
    const REVOKE = 'POST /connections/current/revoke';
    await control('algapay/faults/operation-fault/arm', { operation: REVOKE, status: 404, remaining: 2 });
    await s.service.revoke(TENANT_A);
    await expect(s.service.start(TENANT_A)).rejects.toMatchObject({ code: 'remote_revoke_pending' });
    expect(s.db.rows()).toHaveLength(1);
    const view = await s.service.retryRemoteRevoke(TENANT_A);
    expect(view.remoteRevokePending).toBe(false);
    expect(s.db.rows()[0].capabilities.remote_revoke_confirmation).toBeTruthy();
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

    it('is null (never 0) when the schedule is absent or null', () => {
      for (const fee_schedule of [undefined, null]) {
        const patch = mapConnectionCurrentToPatch({ ...baseCurrent, fee_schedule }, {});
        expect(patch.capabilities?.fee_schedule).toBeNull();
        const view = toConnectionView({ capabilities: patch.capabilities!, grants: {} } as any);
        expect(view.feeSchedule).toBeNull();
        expect(view.feeSchedule).not.toBe(0);
      }
      expect(toConnectionView({ capabilities: {}, grants: {} } as any).feeSchedule).toBeNull();
      expect(toConnectionView({ capabilities: { fee_schedule: null }, grants: {} } as any).feeSchedule).toBeNull();
    });

    it('round trip: populated, version change, explicit zeros, then null/omitted clear stale rates', () => {
      let caps: any = {};
      const apply = (fee_schedule: any) => { caps = mapConnectionCurrentToPatch({ ...baseCurrent, fee_schedule }, caps).capabilities; return toConnectionView({ capabilities: caps, grants: {} } as any).feeSchedule; };
      expect(apply(wireFees)?.version).toBe('7');
      expect(apply({ ...wireFees, version: '8', reference: 'fees_x_8' })?.version).toBe('8');
      const zeros = { ...wireFees, version: '9', reference: 'fees_x_9', card: { percentage_basis_points: 0, fixed_amount: 0 }, ach_debit: { flat_amount: 0 }, return_fee: 0, dispute_fee: 0 };
      expect(apply(zeros)).toMatchObject({ card: { percentageBasisPoints: 0, fixedAmount: 0 }, achDebit: { flatAmount: 0 }, returnFee: 0, disputeFee: 0 });
      expect(apply(wireFees)).not.toBeNull();
      expect(apply(null)).toBeNull();
      expect(apply(wireFees)).not.toBeNull();
      expect(apply(undefined)).toBeNull();
    });

    it('a failed sync leaves the last successful snapshot intact', async () => {
      const s = build();
      const approved = await connect(s);
      expect(approved.feeSchedule).not.toBeNull();
      const stored = JSON.stringify(s.db.rows()[0].capabilities.fee_schedule);
      await control('algapay/faults/operation-fault/arm', { operation: 'GET /connections/current', status: 503 });
      await expect(s.service.refreshState(TENANT_A)).rejects.toBeTruthy();
      expect(JSON.stringify(s.db.rows()[0].capabilities.fee_schedule)).toBe(stored);
      expect((await s.service.getStatus(TENANT_A))?.feeSchedule).toEqual(approved.feeSchedule);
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

    it('projects consoleUrl from ConnectionCurrent to AlgaPayConnectionView and persists it in capabilities', async () => {
      const patch = mapConnectionCurrentToPatch(
        { ...baseCurrent, console_url: 'https://console.algapay.example/merchants/merch_1' },
        {},
      );
      expect(patch.capabilities?.console_url).toBe('https://console.algapay.example/merchants/merch_1');
      const view = toConnectionView({ capabilities: patch.capabilities, grants: {} } as any);
      expect(view.consoleUrl).toBe('https://console.algapay.example/merchants/merch_1');

      // Also verify round-trip through simulator onboarding + getStatus
      const s = build();
      const started = await s.service.start(TENANT_A);
      expect(started.view.consoleUrl).toBeNull();
      await control('algapay/actions/approve-onboarding', { pollHandle: await handleOf(s, TENANT_A) });
      const approved = await s.service.poll(TENANT_A);
      expect(approved.consoleUrl).toMatch(/^https?:\/\/.+\/merchants\//);
      expect((await s.service.getStatus(TENANT_A))?.consoleUrl).toBe(approved.consoleUrl);
    });
  });

  it('guard refuses when no connection exists', async () => {
    const s = build();
    await expect(s.service.assertUsable(TENANT_A)).rejects.toMatchObject({ code: 'not_connected' });
  });
});
