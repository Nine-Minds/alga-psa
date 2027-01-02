import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rules: [] as any[], governed: false, scope: { publishedAssignments: true, resolverSubjects: true } }));
vi.mock('./subject', () => ({ resolveAuthorizationSubject: async () => ({ tenant: 'tenant-a', userId: 'viewer', userType: 'internal', roleIds: [], teamIds: [] }) }));
vi.mock('./subject/tenantScope', () => ({ probeTenantAuthorizationScope: async () => state.scope }));
vi.mock('./bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: async () => state.rules }));
vi.mock('./kernel/builtinRuleResolvers', async (original) => ({
  ...await original<typeof import('./kernel/builtinRuleResolvers')>(),
  resolveAppliedBuiltinResolvers: () => (state.governed ? [{}] : []),
}));

import { canSearchProjectLinks } from './projectSearchAuthorization';

const ask = (user_type: string) => canSearchProjectLinks({} as any, 'tenant-a', { user_id: 'viewer', user_type });

beforeEach(() => Object.assign(state, { rules: [], governed: false, scope: { publishedAssignments: true, resolverSubjects: true } }));

it('is for MSP staff and service principals, never for client users', async () => {
  expect(await ask('internal')).toBe(true);
  expect(await ask('service')).toBe(true);
  expect(await ask('client')).toBe(false);
  state.scope = { publishedAssignments: false, resolverSubjects: false };
  expect(await ask('internal')).toBe(true);
  expect(await ask('client')).toBe(false);
});

it.each(['external_links', 'external_entity_links.external_id', '*'])('ends when the read policy hides %s', async (field) => {
  state.rules = [{ resource: 'project', action: 'read', redactedFields: [field] }];
  expect(await ask('internal')).toBe(false);
  state.rules = [{ resource: 'ticket', action: 'read', redactedFields: [field] }];
  expect(await ask('internal')).toBe(true);
});

it('ends for a governed subject', async () => {
  state.governed = true;
  expect(await ask('internal')).toBe(false);
});
