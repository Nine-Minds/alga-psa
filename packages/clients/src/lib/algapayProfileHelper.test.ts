import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlgapayBillingProfileAuthorizationRow, AlgapayConnectionRow } from '@alga-psa/db';
import { AlgaPayAuthError } from '@alga-psa/shared/lib/algapay';

const secretMap = vi.hoisted(() => new Map<string, string>());
const deleteSecretMock = vi.hoisted(() => vi.fn(async (t: string, n: string) => {
  secretMap.delete(`${t}/${n}`);
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getTenantSecret: vi.fn(async (t: string, n: string) => secretMap.get(`${t}/${n}`)),
    setTenantSecret: vi.fn(async (t: string, n: string, v: string) => {
      secretMap.set(`${t}/${n}`, v);
    }),
    deleteTenantSecret: deleteSecretMock,
  })),
}));

import {
  MspAlgaPayProfileError,
  deriveMspAlgaPayInstallationRef,
  findUsableConnection,
  revokeMspAlgaPayBillingProfileConsent,
  startMspAlgaPayBillingProfileSession,
} from './algapayProfileHelper';

const NOW = new Date('2027-01-15T12:00:00.000Z');
const CONFIG = { environment: 'sandbox' as const, installationId: 'inst-local-alpha' };
const EXPECTED_INST_REF = deriveMspAlgaPayInstallationRef(CONFIG);

function makeConnection(overrides: Partial<AlgapayConnectionRow> = {}): AlgapayConnectionRow {
  return {
    tenant: 'tenant-1',
    connection_id: 'conn-default',
    installation_ref: EXPECTED_INST_REF,
    tenant_ref: 'ten-1',
    status: 'ready',
    health: 'healthy',
    terms_ref: 'terms-1',
    grants: { granted: ['customers:write'] },
    capabilities: {
      enabled: { ach_debit: true, card: true, autopay: true },
      merchant: { merchant_id: 'm-1', display_name: 'Demo', country: 'US', supported_currencies: ['USD'] },
      writer_generation: 1,
    },
    last_sync_at: NOW,
    revoked_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeFakeKnex(state: {
  defaultMapping?: Record<string, unknown> | undefined;
  connectionsById?: Record<string, AlgapayConnectionRow>;
  fallbackReady?: AlgapayConnectionRow;
  authzRow?: AlgapayBillingProfileAuthorizationRow | undefined;
}) {
  const updates: {
    connections: Array<Record<string, unknown>>;
    mappings: Array<Record<string, unknown>>;
    authz: Array<Record<string, unknown>>;
  } = { connections: [], mappings: [], authz: [] };

  const makeBuilder = (table: string) => {
    const filters: Record<string, unknown> = {};
    const builder: any = {
      where(arg: any, val?: any) {
        if (typeof arg === 'string') filters[arg] = val;
        else Object.assign(filters, arg);
        return builder;
      },
      whereNull() {
        return builder;
      },
      orderBy() {
        return builder;
      },
      forUpdate() {
        return builder;
      },
      async first() {
        if (table === 'client_billing_profiles') {
          return { billing_profile_id: 'bp-1', name: 'Main' };
        }
        if (table === 'algapay_merchant_mappings') {
          return state.defaultMapping;
        }
        if (table === 'algapay_connections') {
          if (typeof filters.connection_id === 'string') {
            return state.connectionsById?.[filters.connection_id];
          }
          return state.fallbackReady;
        }
        if (table === 'default_billing_settings') {
          return { default_currency_code: 'USD' };
        }
        if (table === 'algapay_billing_profile_authorizations') {
          return state.authzRow;
        }
        return undefined;
      },
      async update(patch: Record<string, unknown>) {
        if (table === 'algapay_connections') updates.connections.push(patch);
        if (table === 'algapay_merchant_mappings') updates.mappings.push(patch);
        if (table === 'algapay_billing_profile_authorizations') updates.authz.push(patch);
        return 1;
      },
      async insert() {
        return [];
      },
    };
    return builder;
  };

  const knex: any = (table: string) => makeBuilder(table);
  knex.raw = async () => ({ rows: [{ exists: false }] });
  knex.transaction = async (cb: any) => {
    const trx: any = (table: string) => makeBuilder(table);
    trx.raw = knex.raw;
    trx.commit = vi.fn();
    trx.rollback = vi.fn();
    return cb(trx);
  };

  return { knex, updates };
}

describe('MSP algapayProfileHelper (S13 / S4 publish-gate & replay hardening)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    secretMap.clear();
    secretMap.set(
      'tenant-1/algapay_credentials_conn-default',
      JSON.stringify({ access_token: 'tok-1', refresh_token: 'ref-1' }),
    );
    secretMap.set('tenant-1/algapay_poll_handle_conn-default', 'poll-1');
  });

  it('fails closed in findUsableConnection when default mapping is missing or its connection is unusable', async () => {
    const otherReady = makeConnection({ connection_id: 'conn-other-ready' });

    // Unusable (offline) default connection must NOT fall through to another ready connection.
    const offlineDefault = makeConnection({ connection_id: 'conn-default', status: 'offline' });
    const { knex: k1 } = makeFakeKnex({
      defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
      connectionsById: { 'conn-default': offlineDefault, 'conn-other-ready': otherReady },
      fallbackReady: otherReady,
    });
    expect(await findUsableConnection(k1, 'tenant-1')).toBeNull();

    // Missing active default mapping must fail closed even when a ready connection exists.
    const { knex: k2 } = makeFakeKnex({
      defaultMapping: undefined,
      connectionsById: { 'conn-other-ready': otherReady },
      fallbackReady: otherReady,
    });
    expect(await findUsableConnection(k2, 'tenant-1')).toBeNull();
  });

  it('refuses startMspAlgaPayBillingProfileSession on installation identity mismatch and when sync.repair_required is true without calling AlgaPay', async () => {
    const clientFactory = vi.fn();

    // 1. Mismatched installation_ref (e.g., restored appliance backup) -> refused before any remote call
    const mismatchedConn = makeConnection({ installation_ref: 'inst_some_other_appliance' });
    const { knex: kMismatch } = makeFakeKnex({
      defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
      connectionsById: { 'conn-default': mismatchedConn },
    });
    await expect(
      startMspAlgaPayBillingProfileSession({
        knex: kMismatch,
        tenant: 'tenant-1',
        clientId: 'client-1',
        billingProfileId: 'bp-1',
        config: CONFIG,
        clientFactory,
        now: NOW,
      }),
    ).rejects.toThrow(MspAlgaPayProfileError);
    expect(clientFactory).not.toHaveBeenCalled();

    // 2. sync.repair_required === true -> refused before any remote call
    const repairConn = makeConnection({
      capabilities: {
        ...makeConnection().capabilities,
        sync: { repair_required: true },
      },
    });
    const { knex: kRepair } = makeFakeKnex({
      defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
      connectionsById: { 'conn-default': repairConn },
    });
    await expect(
      startMspAlgaPayBillingProfileSession({
        knex: kRepair,
        tenant: 'tenant-1',
        clientId: 'client-1',
        billingProfileId: 'bp-1',
        config: CONFIG,
        clientFactory,
        now: NOW,
      }),
    ).rejects.toThrow(MspAlgaPayProfileError);
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it('persists writer_fenced on stale_writer_generation and disconnected on connection_revoked', async () => {
    const healthyConn = makeConnection();

    // 1. Remote 403 stale_writer_generation -> fences local connection and retires mappings
    const { knex: kFence, updates: fenceUpdates } = makeFakeKnex({
      defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
      connectionsById: { 'conn-default': healthyConn },
    });
    await expect(
      startMspAlgaPayBillingProfileSession({
        knex: kFence,
        tenant: 'tenant-1',
        clientId: 'client-1',
        billingProfileId: 'bp-1',
        config: CONFIG,
        now: NOW,
        clientFactory: () => ({
          upsertCustomer: vi.fn(async () => {
            throw new AlgaPayAuthError({
              status: 403,
              code: 'stale_writer_generation',
              message: 'Stale writer generation',
            });
          }),
          createPayerSession: vi.fn(),
          refreshCredentials: vi.fn(),
        }),
      }),
    ).rejects.toThrow(MspAlgaPayProfileError);

    expect(fenceUpdates.connections).toHaveLength(1);
    expect(fenceUpdates.connections[0]).toMatchObject({ status: 'offline', health: 'degraded' });
    const fencedCaps = JSON.parse(String(fenceUpdates.connections[0].capabilities));
    expect(fencedCaps.writer_fenced).toMatchObject({
      reason: 'stale_writer_generation',
      local_writer_generation: 1,
    });
    expect(fenceUpdates.mappings).toEqual([
      expect.objectContaining({ status: 'retired', is_default: false }),
    ]);

    // 2. Remote 403 connection_revoked -> marks disconnected, retires mappings, deletes secrets
    const { knex: kRevoke, updates: revokeUpdates } = makeFakeKnex({
      defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
      connectionsById: { 'conn-default': healthyConn },
    });
    await expect(
      startMspAlgaPayBillingProfileSession({
        knex: kRevoke,
        tenant: 'tenant-1',
        clientId: 'client-1',
        billingProfileId: 'bp-1',
        config: CONFIG,
        now: NOW,
        clientFactory: () => ({
          upsertCustomer: vi.fn(async () => {
            throw new AlgaPayAuthError({
              status: 403,
              code: 'connection_revoked',
              message: 'Connection revoked',
            });
          }),
          createPayerSession: vi.fn(),
          refreshCredentials: vi.fn(),
        }),
      }),
    ).rejects.toThrow(MspAlgaPayProfileError);

    expect(revokeUpdates.connections).toHaveLength(1);
    expect(revokeUpdates.connections[0]).toMatchObject({ status: 'disconnected', health: 'revoked' });
    expect(revokeUpdates.mappings).toEqual([
      expect.objectContaining({ status: 'retired', is_default: false }),
    ]);
    expect(deleteSecretMock).toHaveBeenCalledWith('tenant-1', 'algapay_credentials_conn-default');
    expect(deleteSecretMock).toHaveBeenCalledWith('tenant-1', 'algapay_poll_handle_conn-default');
  });

  it('does not clobber revoked status on manage_methods, and preserves revoked_at on autopay_authorization', async () => {
    const revokedAt = new Date('2027-01-10T00:00:00.000Z');
    const revokedAuthz: AlgapayBillingProfileAuthorizationRow = {
      tenant: 'tenant-1',
      connection_id: 'conn-default',
      billing_profile_id: 'bp-1',
      client_id: 'client-1',
      customer_reference: 'cus_bp1',
      authorization_reference: 'authz_old_revoked',
      method: 'ach_debit',
      masked_label: 'Checking ••••4821',
      consent_status: 'revoked',
      max_amount_minor: 50_000,
      currency_code: 'USD',
      schedule_timing: 'due_date',
      advance_notice_days: 3,
      next_attempt_at: null,
      authorized_at: new Date('2027-01-01T00:00:00.000Z'),
      revoked_at: revokedAt,
      revoked_reason: 'Revoked by MSP',
      revoked_by_user_id: 'u-1',
      created_at: NOW,
      updated_at: NOW,
    };

    const okClientFactory = () => ({
      upsertCustomer: vi.fn(async () => ({}) as any),
      createPayerSession: vi.fn(async (body: any) => ({
        session_id: 'psess_msp_1',
        customer_reference: body.customer_reference as string,
        hosted_url: 'https://sandbox.pay.algapay.com/p/pstok_msp_1',
        expires_at: '2027-01-15T12:30:00.000Z',
        created_at: NOW.toISOString(),
        purpose: body.purpose,
      })),
      refreshCredentials: vi.fn(),
    });

    // manage_methods leaves revoked row untouched
    const { knex: kManage, updates: manageUpdates } = makeFakeKnex({
      defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
      connectionsById: { 'conn-default': makeConnection() },
      authzRow: revokedAuthz,
    });
    await startMspAlgaPayBillingProfileSession({
      knex: kManage,
      tenant: 'tenant-1',
      clientId: 'client-1',
      billingProfileId: 'bp-1',
      purpose: 'manage_methods',
      config: CONFIG,
      clientFactory: okClientFactory,
      now: NOW,
    });
    expect(manageUpdates.authz).toHaveLength(0);

    // autopay_authorization transitions revoked -> pending while keeping revoked_at + old authorization_reference
    const { knex: kReauth, updates: reauthUpdates } = makeFakeKnex({
      defaultMapping: { connection_id: 'conn-default', is_default: true, status: 'active', writer_generation: 1 },
      connectionsById: { 'conn-default': makeConnection() },
      authzRow: revokedAuthz,
    });
    await startMspAlgaPayBillingProfileSession({
      knex: kReauth,
      tenant: 'tenant-1',
      clientId: 'client-1',
      billingProfileId: 'bp-1',
      purpose: 'autopay_authorization',
      config: CONFIG,
      clientFactory: okClientFactory,
      now: NOW,
    });
    expect(reauthUpdates.authz).toHaveLength(1);
    expect(reauthUpdates.authz[0]).toMatchObject({ consent_status: 'pending' });
    expect(reauthUpdates.authz[0]).not.toHaveProperty('revoked_at');
    expect(reauthUpdates.authz[0]).not.toHaveProperty('authorization_reference');
  });

  it('revokes all non-revoked authorization rows across connections (older active + newer pending), invalidates cap approvals, and enqueues remote revoke for active reference', async () => {
    const connOld = makeConnection({ connection_id: 'conn-old', status: 'offline' });
    const connNew = makeConnection({ connection_id: 'conn-new', status: 'ready' });
    const authzRows: AlgapayBillingProfileAuthorizationRow[] = [
      {
        tenant: 'tenant-1',
        connection_id: 'conn-old',
        billing_profile_id: 'bp-1',
        client_id: 'client-1',
        customer_reference: 'cus_old',
        authorization_reference: 'authz_old_active',
        method: 'ach_debit',
        masked_label: 'Checking ••••4821',
        consent_status: 'active',
        max_amount_minor: 50_000,
        currency_code: 'USD',
        schedule_timing: 'due_date',
        advance_notice_days: 3,
        next_attempt_at: new Date('2027-01-20T00:00:00.000Z'),
        authorized_at: new Date('2027-01-01T00:00:00.000Z'),
        revoked_at: null,
        revoked_reason: null,
        revoked_by_user_id: null,
        created_at: new Date('2027-01-01T00:00:00.000Z'),
        updated_at: new Date('2027-01-05T00:00:00.000Z'),
      },
      {
        tenant: 'tenant-1',
        connection_id: 'conn-new',
        billing_profile_id: 'bp-1',
        client_id: 'client-1',
        customer_reference: 'cus_new',
        authorization_reference: null,
        method: null,
        masked_label: null,
        consent_status: 'pending',
        max_amount_minor: null,
        currency_code: 'USD',
        schedule_timing: 'due_date',
        advance_notice_days: 3,
        next_attempt_at: null,
        authorized_at: null,
        revoked_at: null,
        revoked_reason: null,
        revoked_by_user_id: null,
        created_at: new Date('2027-01-10T00:00:00.000Z'),
        updated_at: new Date('2027-01-12T00:00:00.000Z'),
      },
    ];

    const capApprovalUpdates: Array<{ filters: Record<string, unknown>; patch: Record<string, unknown> }> = [];
    const outboxInserts: Array<Record<string, unknown>> = [];

    const makeMultiBuilder = (table: string) => {
      const filters: Record<string, unknown> = {};
      const builder: any = {
        where(arg: any, val?: any) {
          if (typeof arg === 'string') filters[arg] = val;
          else Object.assign(filters, arg);
          return builder;
        },
        orderBy() {
          return builder;
        },
        forUpdate() {
          if (table === 'algapay_billing_profile_authorizations') {
            return Promise.resolve(
              authzRows.filter(
                (r) =>
                  (!filters.billing_profile_id || r.billing_profile_id === filters.billing_profile_id) &&
                  (!filters.client_id || r.client_id === filters.client_id),
              ),
            );
          }
          return builder;
        },
        async first() {
          if (table === 'client_billing_profiles') {
            return { billing_profile_id: 'bp-1', name: 'Main' };
          }
          if (table === 'algapay_merchant_mappings') {
            return { connection_id: 'conn-new', is_default: true, status: 'active', writer_generation: 1 };
          }
          if (table === 'algapay_connections') {
            if (filters.connection_id === 'conn-new') return connNew;
            if (filters.connection_id === 'conn-old') return connOld;
          }
          if (table === 'default_billing_settings') {
            return { default_currency_code: 'USD' };
          }
          return undefined;
        },
        update(patch: Record<string, unknown>) {
          if (table === 'algapay_billing_profile_authorizations') {
            const matched = authzRows.filter(
              (r) =>
                r.connection_id === filters.connection_id &&
                r.billing_profile_id === filters.billing_profile_id,
            );
            const updated = matched.map((r) => {
              Object.assign(r, patch);
              return { ...r };
            });
            return { returning: async () => updated };
          }
          if (table === 'algapay_invoice_cap_approvals') {
            capApprovalUpdates.push({ filters: { ...filters }, patch });
            return Promise.resolve(1);
          }
          return Promise.resolve(1);
        },
        insert(row: Record<string, unknown>) {
          if (table === 'algapay_command_outbox') {
            outboxInserts.push(row);
          }
          return {
            onConflict: () => ({ ignore: async () => [] }),
          };
        },
      };
      return builder;
    };

    const knex: any = (table: string) => makeMultiBuilder(table);
    knex.raw = async () => ({ rows: [{ exists: false }] });
    knex.transaction = async (cb: any) => {
      const trx: any = (table: string) => makeMultiBuilder(table);
      trx.raw = knex.raw;
      trx.commit = vi.fn();
      trx.rollback = vi.fn();
      return cb(trx);
    };

    const view = await revokeMspAlgaPayBillingProfileConsent({
      knex,
      tenant: 'tenant-1',
      clientId: 'client-1',
      billingProfileId: 'bp-1',
      actorUserId: 'admin-1',
      reason: 'Client requested stop',
      now: NOW,
    });

    expect(view.consentStatus).toBe('revoked');
    expect(authzRows.every((r) => r.consent_status === 'revoked')).toBe(true);
    expect(authzRows.find((r) => r.connection_id === 'conn-old')?.next_attempt_at).toBeNull();
    expect(capApprovalUpdates.map((u) => u.filters.connection_id).sort()).toEqual(['conn-new', 'conn-old']);
    expect(outboxInserts).toHaveLength(1);
    expect(outboxInserts[0]).toMatchObject({
      connection_id: 'conn-old',
      operation: 'authorization.revoke',
      idempotency_key: 'authz:revoke:bp-1:authz_old_active',
      payload: expect.objectContaining({
        billing_profile_id: 'bp-1',
        authorization_reference: 'authz_old_active',
        reason: 'Client requested stop',
      }),
    });
  });
});
