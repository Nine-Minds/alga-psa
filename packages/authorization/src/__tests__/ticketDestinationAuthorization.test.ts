// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The destination gate of a ticket update, with the real authorization kernel. The policy snapshot, the client and
 * contact scope, and the tables are faked, so no database is needed.
 */
const state = vi.hoisted(() => ({
  statements: 0,
  rules: [] as any[],
  /** Clients and contacts the `client` bundle permits; null when nothing narrows them. */
  clientScope: null as null | { clients: string[]; contacts: string[] },
  scopeError: null as Error | null,
  rows: {} as Record<string, Record<string, unknown> | undefined>,
  assetCount: 0,
  assetFilters: [] as unknown[],
  /** The records the kernel was asked to judge. */
  judged: [] as any[],
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (name: string) => {
      let id: unknown;
      const builder: any = {
        where: (criteria: unknown) => {
          if (typeof criteria === 'object' && criteria) {
            id = Object.values(criteria)[0];
            if (name === 'asset_associations as aa') state.assetFilters.push(criteria);
          }
          return builder;
        },
        countDistinct: () => builder,
        first: async () => {
          state.statements += 1;
          return name === 'asset_associations as aa' ? { count: String(state.assetCount) } : state.rows[`${name}:${id}`];
        },
      };
      return builder;
    },
    tenantJoin: () => undefined,
  }),
}));

vi.mock('../clientScopeAuthorization', () => ({
  createClientScopeContext: async () => {
    state.statements += 1;
    if (state.scopeError) throw state.scopeError;
    return {
      permits: async (resource: 'client' | 'contact', id: string) =>
        !state.clientScope || state.clientScope[resource === 'client' ? 'clients' : 'contacts'].includes(id),
      narrowing: async () => ({ narrowed: state.clientScope !== null }),
    };
  },
}));

vi.mock('../bundles/service', () => ({
  authorizationEvaluationSnapshotQuery: vi.fn(),
  bundleNarrowingRuleFromRow: (rule: unknown) => rule,
  loadAuthorizationEvaluationSnapshot: async () => {
    state.statements += 1;
    return { roleIds: [], teamIds: [], managedUserIds: [], portfolioClientIds: [], rules: state.rules };
  },
}));

vi.mock('../kernel/builtinRuleResolvers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../kernel/builtinRuleResolvers')>()),
  builtinResolverSubjectsExistExpression: () => undefined,
}));

vi.mock('../kernel', async (importOriginal) => {
  const kernel = await importOriginal<typeof import('../kernel')>();
  return {
    ...kernel,
    createAuthorizationKernel: (...args: Parameters<typeof kernel.createAuthorizationKernel>) => {
      const real = kernel.createAuthorizationKernel(...args);
      return {
        ...real,
        authorizeMutation: (input: Parameters<typeof real.authorizeMutation>[0]) => {
          state.judged.push(input.record);
          return real.authorizeMutation(input);
        },
      };
    },
  };
});

import { assertTicketDestinationAllowed, TicketDestinationOwnershipError } from '../ticketRecordAuthorization';

const current = {
  ticket_id: 'ticket', assigned_to: null, entered_by: null, board_id: 'board', assigned_team_id: null,
  client_id: 'client-a', contact_name_id: 'contact-a', location_id: 'location-a', billing_profile_id: 'profile-a',
};
const user = { tenant: 'tenant', user_id: 'user', user_type: 'internal', roles: [] } as any;

const check = (proposed: Record<string, unknown>, stored: Record<string, unknown> = {}) =>
  assertTicketDestinationAllowed({ trx: {} as any, tenant: 'tenant', user, current: { ...current, ...stored }, proposed });

const onlyClients = (...ids: string[]) => ({
  id: 'rule', resource: 'ticket', action: 'update', templateKey: 'selected_clients', constraintKey: null,
  selectedClientIds: ids, config: { selectedClientIds: ids },
});
const restrictTicketToClientA = () => {
  state.rules = [onlyClients('client-a'), { ...onlyClients('client-a'), id: 'read', action: 'read' }];
};

const refusal = async (promise: Promise<unknown>) => promise.then(
  () => { throw new Error('expected a refusal'); },
  (error: Error) => error,
);

beforeEach(() => {
  state.statements = 0;
  state.rules = [];
  state.clientScope = null;
  state.scopeError = null;
  state.assetCount = 0;
  state.assetFilters = [];
  state.judged = [];
  state.rows = {
    'client_portal_visibility_groups:group-b': { client_id: 'client-b' },
    'contacts:contact-a': { client_id: 'client-a' },
    'contacts:contact-b': { client_id: 'client-b' },
    'client_locations:location-a': { client_id: 'client-a' },
    'client_locations:location-b': { client_id: 'client-b' },
    'client_billing_profiles:profile-a': { client_id: 'client-a' },
    'client_billing_profiles:profile-b': { client_id: 'client-b' },
  };
});

describe('assertTicketDestinationAllowed', () => {
  it.each([
    ['nothing supplied', {}],
    ['fields set to undefined', { client_id: undefined, contact_name_id: undefined, location_id: undefined }],
    ['the stored values re-sent', { client_id: 'client-a', contact_name_id: 'contact-a', billing_profile_id: 'profile-a' }],
  ])('issues no query for an unchanged placement: %s', async (_name, proposed) => {
    expect(await check(proposed)).toEqual({});
    expect(state.statements).toBe(0);
  });

  it('treats an empty string as null', async () => {
    expect(await check({ location_id: '' }, { location_id: null })).toEqual({});
    expect(state.statements).toBe(0);
  });

  it('refuses a client outside the scope without naming it', async () => {
    state.clientScope = { clients: ['client-a'], contacts: ['contact-a'] };
    const error = await refusal(check({ client_id: 'client-b' }));
    expect(error.message).toBe('Permission denied: Cannot access ticket');
    expect(error.message).not.toContain('client-b');
  });

  it('refuses a user restricted on `ticket` only', async () => {
    restrictTicketToClientA();
    expect((await refusal(check({ client_id: 'client-b' }))).message).toMatch(/Permission denied/);
  });

  it('refuses a user restricted on `client` only', async () => {
    state.clientScope = { clients: ['client-a'], contacts: ['contact-a'] };
    expect((await refusal(check({ client_id: 'client-b' }))).message).toMatch(/Permission denied/);
  });

  it('refuses a contact outside the scope', async () => {
    state.clientScope = { clients: ['client-a'], contacts: ['contact-a'] };
    expect((await refusal(check({ contact_name_id: 'contact-b' }))).message).toMatch(/Permission denied/);
  });

  it('refuses a ticket with no client for a client-restricted user, and allows it for an unrestricted one', async () => {
    restrictTicketToClientA();
    expect((await refusal(check({ client_id: null }))).message).toMatch(/Permission denied/);

    state.rules = [];
    state.clientScope = { clients: ['client-a'], contacts: [] };
    expect((await refusal(check({ client_id: null }))).message).toMatch(/Permission denied/);

    state.clientScope = null;
    expect(await check({ client_id: null })).toEqual({ contact_name_id: null, location_id: null, billing_profile_id: null });
  });

  it.each([
    ['contact_name_id', 'contact-b', 'missing-contact'],
    ['location_id', 'location-b', 'missing-location'],
    ['billing_profile_id', 'profile-b', 'missing-profile'],
  ])('refuses another client\'s %s, with the same message as a missing one', async (field, other, missing) => {
    const wrongClient = await refusal(check({ [field]: other }));
    const noRow = await refusal(check({ [field]: missing }));
    expect(wrongClient).toBeInstanceOf(TicketDestinationOwnershipError);
    expect(wrongClient).toMatchObject({ field });
    expect(noRow.message).toBe(wrongClient.message);
  });

  it('refuses a supplied, unchanged value that does not belong to the new client', async () => {
    expect(await refusal(check({ client_id: 'client-b', contact_name_id: 'contact-a' })))
      .toMatchObject({ field: 'contact_name_id' });
  });

  it('returns omitted values of another client for clearing', async () => {
    expect(await check({ client_id: 'client-b' }))
      .toEqual({ contact_name_id: null, location_id: null, billing_profile_id: null });
  });

  it('does not clear omitted values that belong to the new client', async () => {
    state.rows['client_locations:location-a'] = { client_id: 'client-b' };
    expect(await check({ client_id: 'client-b' })).toEqual({ contact_name_id: null, billing_profile_id: null });
  });

  it('refuses another client\'s asset, giving only a count', async () => {
    state.assetCount = 2;
    const error = await refusal(check({ client_id: 'client-b' }));
    expect(error.message).toBe(
      'Invalid asset: 2 linked assets belong to another client. Unlink before changing the client.',
    );
  });

  it('counts client-owned assets only, so an MSP-owned asset does not block a move', async () => {
    await check({ client_id: 'client-b' });
    expect(state.assetFilters[0]).toMatchObject({ 'a.ownership': 'client' });
  });

  it('checks scope before saying anything about ownership or assets', async () => {
    state.clientScope = { clients: ['client-a'], contacts: ['contact-a'] };
    state.assetCount = 2;
    expect((await refusal(check({ client_id: 'client-b', location_id: 'location-a' }))).message)
      .toBe('Permission denied: Cannot access ticket');
  });

  it.each([
    ['a client change drops it', { client_id: 'client-b' }, null],
    ['a client change with a supplied group takes that one', { client_id: 'client-b', contact_group_id: 'group-b' }, 'group-b'],
    ['a supplied empty group is none', { contact_name_id: '', contact_group_id: '' }, null],
    ['an edit that keeps the client keeps it', { location_id: null }, 'group-a'],
  ])('judges the contact group as it will be written: %s', async (_name, proposed, expected) => {
    // The stored group is never in the returned fields: `prepareTicketContactGroupPatch` clears it.
    expect(await check(proposed, { contact_group_id: 'group-a' })).not.toHaveProperty('contact_group_id');
    expect(state.judged).toHaveLength(1);
    expect(state.judged[0].contactGroupId).toBe(expected);
  });

  it('rejects when the scope cannot be loaded', async () => {
    state.scopeError = new Error('scope unavailable');
    await expect(check({ client_id: 'client-b' })).rejects.toThrow('scope unavailable');
  });
});
