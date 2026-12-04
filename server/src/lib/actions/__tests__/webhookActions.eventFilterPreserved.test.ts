import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  insert: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { warn: (...a: unknown[]) => state.warn(...a), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: any) => (...args: any[]) =>
    action({ user_id: 'u1', tenant: 't1', user_type: 'internal' }, { tenant: 't1' }, ...args),
}));
vi.mock('@alga-psa/auth/actions', () => ({ getUserRoles: async () => [{ role_name: 'Admin' }] }));
vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: {
    getById: (...a: unknown[]) => state.getById(...a),
    update: (...a: unknown[]) => state.update(...a),
    insert: (...a: unknown[]) => state.insert(...a),
  },
}));
vi.mock('@/lib/db', () => ({ runWithTenant: async (_t: string, cb: () => Promise<unknown>) => cb() }));

import { upsertWebhook } from '../webhookActions';

const WEBHOOK = '22222222-2222-4222-8222-222222222222';
const ENTITY_A = '33333333-3333-4333-8333-333333333333';
const ENTITY_B = '44444444-4444-4444-8444-444444444444';

const row = (eventFilter: Record<string, unknown> | null) => ({
  webhookId: WEBHOOK,
  tenant: 't1',
  name: 'Hook',
  url: 'https://example.test/h',
  method: 'POST',
  eventTypes: ['ticket.updated'],
  isActive: true,
  verifySsl: true,
  customHeaders: null,
  eventFilter,
  payloadFields: null,
  retryConfig: null,
  rateLimitPerMin: 100,
  totalDeliveries: 0,
  successfulDeliveries: 0,
  failedDeliveries: 0,
  consecutiveFailures: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const input = (extra: Record<string, unknown> = {}) =>
  ({ name: 'Hook', url: 'https://example.test/h', eventTypes: ['ticket.updated'], ...extra }) as any;

const savedFilter = () => state.update.mock.calls[0][2].eventFilter;

/**
 * The settings UI only edits the entity id list, but `conditions`, `tags` and
 * `entity_types` set through the REST API are enforced at delivery time. A UI
 * save must therefore merge, not replace: dropping them would silently widen
 * the webhook back to every event in the tenant (ticket alga-2026-0003500).
 */
describe('admin upsertWebhook: API-only event_filter parts survive a UI save', () => {
  beforeEach(() => {
    state.getById.mockReset();
    state.update.mockReset();
    state.insert.mockReset();
    state.warn.mockReset();
    state.update.mockImplementation(async (_id: string, _t: string, patch: any) => row(patch.eventFilter ?? null));
    state.insert.mockImplementation(async (v: any) => row(v.eventFilter ?? null));
  });

  it('keeps conditions, tags and entity_types when the UI sends no entity ids', async () => {
    const stored = {
      entity_types: ['ticket'],
      conditions: [{ field: 'board_id', operator: 'equals', value: 'b-1' }],
      tags: ['vip'],
      entity_ids: [ENTITY_A],
    };
    state.getById.mockResolvedValue(row(stored));

    await (upsertWebhook as any)(input({ webhookId: WEBHOOK, entityIds: [] }));

    expect(savedFilter()).toEqual({
      entity_types: ['ticket'],
      conditions: [{ field: 'board_id', operator: 'equals', value: 'b-1' }],
      tags: ['vip'],
    });
  });

  it('replaces only entity_ids when the UI sends a new list', async () => {
    state.getById.mockResolvedValue(row({ tags: ['vip'], entity_ids: [ENTITY_A] }));

    await (upsertWebhook as any)(input({ webhookId: WEBHOOK, entityIds: [ENTITY_B] }));

    expect(savedFilter()).toEqual({ tags: ['vip'], entity_ids: [ENTITY_B] });
  });

  it('still clears the column when nothing is left to keep', async () => {
    state.getById.mockResolvedValue(row({ entity_ids: [ENTITY_A] }));

    await (upsertWebhook as any)(input({ webhookId: WEBHOOK, entityIds: [] }));

    expect(savedFilter()).toBeNull();
  });

  it('writes only the entity ids on create (there is nothing stored to merge)', async () => {
    await (upsertWebhook as any)(input({ entityIds: [ENTITY_A, ENTITY_A] }));

    expect(state.insert.mock.calls[0][0].eventFilter).toEqual({ entity_ids: [ENTITY_A] });
  });

  it('ignores a malformed stored filter instead of spreading it', async () => {
    state.getById.mockResolvedValue(row(['not', 'an', 'object'] as unknown as Record<string, unknown>));

    await (upsertWebhook as any)(input({ webhookId: WEBHOOK, entityIds: [ENTITY_B] }));

    expect(savedFilter()).toEqual({ entity_ids: [ENTITY_B] });
  });

  // The screen cannot edit the preserved parts, so it saves anyway; the log
  // line is what support follows when the webhook goes quiet. The REST API
  // rejects the same combination with a 400.
  it('warns when the chosen event types no longer fit the preserved filter', async () => {
    state.getById.mockResolvedValue(row({ tags: ['vip'] }));

    const result: any = await (upsertWebhook as any)(
      input({ webhookId: WEBHOOK, eventTypes: ['quote.sent'] }),
    );

    expect(result.webhook).toBeDefined();
    expect(savedFilter()).toEqual({ tags: ['vip'] });
    expect(state.warn).toHaveBeenCalledTimes(1);
    expect(String(state.warn.mock.calls[0][0])).toContain('taggable');
  });

  it('stays quiet when the preserved filter still fits', async () => {
    state.getById.mockResolvedValue(row({ tags: ['vip'] }));

    await (upsertWebhook as any)(input({ webhookId: WEBHOOK, eventTypes: ['ticket.updated'] }));

    expect(state.warn).not.toHaveBeenCalled();
  });
});
