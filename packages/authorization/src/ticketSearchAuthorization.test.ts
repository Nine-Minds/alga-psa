import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ rules: [] as any[], fail: false }));
vi.mock('./subject', () => ({ resolveAuthorizationSubject: async () => ({ tenant: 'tenant-a', userId: 'viewer', userType: 'internal', roleIds: [], teamIds: [] }) }));
vi.mock('./bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: async () => {
  if (state.fail) throw new Error('policy unavailable');
  return state.rules;
} }));
import { canSearchTicketOrigins } from './ticketSearchAuthorization';
beforeEach(() => { state.rules = []; state.fail = false; });
it.each(['external_links.external_id', 'external_links', 'external_entity_links.external_id', 'external_entity_links', 'ticket_number', '*'])(
  'blocks source-number membership when %s is hidden', async field => {
    state.rules = [{ resource: 'ticket', action: 'read', redactedFields: [field], constraintKey: 'hide_sensitive_fields' }];
    expect(await canSearchTicketOrigins({} as any, 'tenant-a', { user_id: 'viewer' })).toBe(false);
  },
);
it('keeps unrelated resource/action redactions out of ticket read predicates', async () => {
  state.rules = [{ resource: 'project', action: 'read', redactedFields: ['*'] }, { resource: 'ticket', action: 'update', redactedFields: ['*'] }];
  expect(await canSearchTicketOrigins({} as any, 'tenant-a', { user_id: 'viewer' })).toBe(true);
});
it('propagates policy lookup failures instead of granting origin search', async () => {
  state.fail = true;
  await expect(canSearchTicketOrigins({} as any, 'tenant-a', { user_id: 'viewer' })).rejects.toThrow('policy unavailable');
});
