import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuoteActionAuthorizer } from '../quoteActionAuthorization';
import { createRecordProjectionPolicy, QUOTE_RECORD_SOURCE } from '../recordProjectionDescriptors';

const mocks = vi.hoisted(() => ({ rules: vi.fn(), allowSelf: vi.fn() }));
vi.mock('../bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: mocks.rules }));
vi.mock('../quoteSelfApproval', () => ({ resolveAllowSelfApprovalFlag: mocks.allowSelf }));

const principal = { tenant: 'tenant', userId: 'actor', userType: 'internal' as const, apiKeyId: 'key' };
const quote = { quote_id: 'quote', client_id: 'client', created_by: 'actor' };

beforeEach(() => {
  mocks.rules.mockReset().mockResolvedValue([]);
  mocks.allowSelf.mockReset().mockResolvedValue(false);
});

describe('quote authorization and projection', () => {
  it('T001 fails closed on either rule lookup', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.rules.mockRejectedValueOnce(new Error('rules unavailable'));
      const authorize = createQuoteActionAuthorizer({} as never, principal, async () => true);
      await expect(authorize('read', quote)).rejects.toThrow('Quote authorization rules are unavailable');
      mocks.rules.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('rules unavailable'));
      await expect(authorize('update', quote)).rejects.toThrow('Quote authorization rules are unavailable');
    } finally {
      log.mockRestore();
    }
  });

  it.each(['update', 'delete', 'approve', 'convert', 'link'] as const)(
    'T017 evaluates the actual %s grant without dropping the API key',
    async (operation) => {
      mocks.allowSelf.mockResolvedValue(true);
      const action = operation === 'convert' || operation === 'link' ? 'update' : operation;
      mocks.rules.mockImplementation(async (_conn, input) => input.resource.action === 'read' ? [] : [{
        id: 'scope',
        resource: 'billing',
        action,
        templateKey: 'selected_clients',
        selectedClientIds: ['another-client'],
      }]);
      const authorize = createQuoteActionAuthorizer({} as never, principal, async () => true);
      expect((await authorize(operation, quote)).allowed).toBe(false);
      expect(mocks.rules.mock.calls.map(([, input]) => input.resource.action)).toEqual(expect.arrayContaining(['read', action]));
      expect(mocks.rules.mock.calls.at(-1)![1].subject.apiKeyId).toBe('key');
    },
  );

  it('T013 requires create and read for conversion while permitting read-only preview', async () => {
    const authorize = createQuoteActionAuthorizer({} as never, principal, async (_, action) => action !== 'create');
    expect((await authorize('read', quote)).allowed).toBe(true);
    expect((await authorize('convert', quote)).allowed).toBe(false);
  });

  it('T014 denies client-side billing grants for MSP authoring', async () => {
    const authorize = createQuoteActionAuthorizer({} as never, { ...principal, userType: 'client' }, async () => true);
    for (const action of ['create', 'update', 'delete', 'approve', 'requestChanges', 'convert', 'link'] as const) {
      expect((await authorize(action, quote)).allowed).toBe(false);
    }
    expect(mocks.rules).not.toHaveBeenCalled();
  });

  it('T008 preserves the sole approver exception', async () => {
    const authorize = createQuoteActionAuthorizer({} as never, principal, async () => true);
    expect((await authorize('approve', quote)).allowed).toBe(false);
    mocks.allowSelf.mockResolvedValue(true);
    expect(await authorize('approve', quote)).toMatchObject({ allowed: true, selfApproved: true });
  });

  it('T005 resolves aliases in attached and unrestricted quote projections', () => {
    const record = { ...quote, internal_notes: 'private', cost: 125, margin_amount: 250, quote_items: [
      { quote_item_id: 'item', description: 'Line', cost: 125, cost_currency: 'USD', unit_price: 375, net_amount: 375 },
    ] };
    const project = (redactions: string[]) =>
      createRecordProjectionPolicy(redactions, QUOTE_RECORD_SOURCE).project(record, QUOTE_RECORD_SOURCE);
    expect(project([])).toEqual(record);
    const restricted = project(['internal_cost', 'margin', 'internal_notes']);
    expect(restricted).not.toHaveProperty('internal_notes');
    expect(restricted).not.toHaveProperty('cost');
    expect(restricted).not.toHaveProperty('margin_amount');
    expect(restricted?.quote_items).toEqual([{ quote_item_id: 'item', description: 'Line', net_amount: null }]);
  });
});
