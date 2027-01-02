import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dbState = vi.hoisted(() => ({
  storedRow: null as Record<string, unknown> | null,
  getConnectionMock: vi.fn(async () => {
    function knex(table: string) {
      if (table !== 'webhooks') {
        throw new Error(`Unhandled table: ${table}`);
      }
      const chain: any = {
        where: () => chain,
        first: async () => dbState.storedRow,
        del: () => chain,
        returning: async () => dbState.storedRow ? [dbState.storedRow] : [],
      };
      return chain;
    }
    (knex as any).fn = { now: () => 'NOW()' };
    (knex as any).transaction = async (callback: (trx: typeof knex) => unknown) => callback(knex);
    return knex;
  }),
}));

const secretsState = vi.hoisted(() => ({
  store: new Map<string, string>(),
  setTenantSecretMock: vi.fn(),
  getTenantSecretMock: vi.fn(),
  deleteTenantSecretMock: vi.fn(),
}));

vi.mock('@/lib/db/db', () => ({
  getConnection: (...args: unknown[]) => dbState.getConnectionMock(...args),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    setTenantSecret: (...args: unknown[]) => secretsState.setTenantSecretMock(...args),
    getTenantSecret: (...args: unknown[]) => secretsState.getTenantSecretMock(...args),
    deleteTenantSecret: (...args: unknown[]) => secretsState.deleteTenantSecretMock(...args),
  }),
}));

import { webhookModel, buildWebhookSigningSecretName, buildWebhookSigningSecretVaultPath } from '@/lib/webhooks/webhookModel';
import { signRequest, verifyWebhookSignature } from '@/lib/webhooks/sign';

const TENANT = 'tenant-a';
const WEBHOOK_ID = '11111111-1111-1111-1111-111111111111';
const SECRET_NAME = buildWebhookSigningSecretName(WEBHOOK_ID);
const VAULT_PATH = buildWebhookSigningSecretVaultPath(TENANT, SECRET_NAME);

function seedWebhookRow() {
  dbState.storedRow = {
    tenant: TENANT,
    webhook_id: WEBHOOK_ID,
    name: 'My webhook',
    url: 'https://example.com/hook',
    method: 'POST',
    event_types: ['ticket.assigned'],
    custom_headers: null,
    event_filter: null,
    signing_secret_vault_path: VAULT_PATH,
    security_type: 'hmac',
    verify_ssl: true,
    retry_config: null,
    rate_limit_per_min: 100,
    is_active: true,
    total_deliveries: 0,
    successful_deliveries: 0,
    failed_deliveries: 0,
    last_delivery_at: null,
    last_success_at: null,
    last_failure_at: null,
    auto_disabled_at: null,
    created_by_user_id: 'user-1',
    created_at: new Date(),
    updated_at: new Date(),
  };
}

describe('webhook secret lifecycle (T032)', () => {
  beforeEach(() => {
    secretsState.store.clear();
    secretsState.setTenantSecretMock.mockReset();
    secretsState.getTenantSecretMock.mockReset();
    secretsState.deleteTenantSecretMock.mockReset();

    secretsState.setTenantSecretMock.mockImplementation(
      async (tenant: string, name: string, value: string) => {
        secretsState.store.set(`${tenant}/${name}`, value);
      },
    );
    secretsState.getTenantSecretMock.mockImplementation(
      async (tenant: string, name: string) => secretsState.store.get(`${tenant}/${name}`),
    );
    secretsState.deleteTenantSecretMock.mockImplementation(
      async (tenant: string, name: string) => {
        secretsState.store.delete(`${tenant}/${name}`);
      },
    );

    dbState.getConnectionMock.mockClear();
    seedWebhookRow();
  });

  afterEach(() => {
    dbState.storedRow = null;
  });

  it('getById strips signing_secret_vault_path and returns no /signing_secret/i field', async () => {
    const webhook = await webhookModel.getById(WEBHOOK_ID, TENANT);
    expect(webhook).not.toBeNull();

    const json = JSON.stringify(webhook);
    expect(/signing[_-]?secret/i.test(json)).toBe(false);
    expect(Object.keys(webhook!).some((k) => /signing[_-]?secret/i.test(k))).toBe(false);
  });

  it('getSigningSecret returns the plaintext secret stored via the provider', async () => {
    const ORIGINAL = 'original-secret';
    secretsState.store.set(`${TENANT}/${SECRET_NAME}`, ORIGINAL);

    const resolved = await webhookModel.getSigningSecret(WEBHOOK_ID, TENANT);
    expect(resolved).toBe(ORIGINAL);
    expect(secretsState.getTenantSecretMock).toHaveBeenCalledWith(TENANT, SECRET_NAME);
  });

  it('rotation: a new secret invalidates signatures produced with the old secret', async () => {
    const OLD_SECRET = 'old-secret';
    const NEW_SECRET = 'new-secret-after-rotation';

    secretsState.store.set(`${TENANT}/${SECRET_NAME}`, OLD_SECRET);

    // Rotate by overwriting the stored secret (mirrors what rotateWebhookSecret does
    // server-side: generate plaintext + setTenantSecret + return plaintext once).
    await secretsState.setTenantSecretMock(TENANT, SECRET_NAME, NEW_SECRET);

    const newSecret = await webhookModel.getSigningSecret(WEBHOOK_ID, TENANT);
    expect(newSecret).toBe(NEW_SECRET);

    // A body signed with the NEW secret must not verify with the OLD secret.
    const body = JSON.stringify({ event_id: 'e1', event_type: 'ticket.assigned' });
    const ts = Math.floor(Date.now() / 1000);
    const headerSignedWithNew = signRequest(NEW_SECRET, body, ts);

    expect(verifyWebhookSignature(headerSignedWithNew, body, NEW_SECRET)).toBe(true);
    expect(verifyWebhookSignature(headerSignedWithNew, body, OLD_SECRET)).toBe(false);
  });

  describe('rotation grace window', () => {
    const now = new Date('2026-12-21T12:00:00.000Z');
    const setGrace = (previous_expires_at: string | null) => {
      dbState.storedRow!.subscription_meta = previous_expires_at ? { secret_rotation: { previous_expires_at } } : null;
      secretsState.store.set(`${TENANT}/${SECRET_NAME}`, 'current');
      secretsState.store.set(`${TENANT}/${SECRET_NAME}_previous`, 'previous');
    };

    it.each([
      ['open', '2026-12-21T12:00:01.000Z', ['current', 'previous']],
      ['just closed', '2026-12-21T12:00:00.000Z', ['current']],
      ['absent', null, ['current']],
    ])('returns the previous secret only while the window is open (%s)', async (_label, until, expected) => {
      setGrace(until);
      await expect(webhookModel.getSigningSecrets(WEBHOOK_ID, TENANT, now)).resolves.toEqual(expected);
    });
  });

  it('deleting an MCP subscription removes the current and the previous secret', async () => {
    Object.assign(dbState.storedRow!, { owner_kind: 'mcp_user', delivery_profile: 'mcp_events' });
    secretsState.store.set(`${TENANT}/${SECRET_NAME}`, 'current');
    secretsState.store.set(`${TENANT}/${SECRET_NAME}_previous`, 'previous');

    await webhookModel.delete(WEBHOOK_ID, TENANT);

    expect([...secretsState.store.keys()]).toEqual([]);
  });

  it('deleting still succeeds when there is no previous secret', async () => {
    Object.assign(dbState.storedRow!, { owner_kind: 'mcp_user', delivery_profile: 'mcp_events' });
    secretsState.deleteTenantSecretMock.mockRejectedValue(new Error('not found'));

    await expect(webhookModel.delete(WEBHOOK_ID, TENANT)).resolves.toMatchObject({ webhookId: WEBHOOK_ID });
  });
});
