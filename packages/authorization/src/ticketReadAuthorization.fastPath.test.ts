import knexFactory from 'knex';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserWithRoles } from '@alga-psa/types';

const probe = vi.hoisted(() => vi.fn());
const resolveSubject = vi.hoisted(() => vi.fn());
const resolveRules = vi.hoisted(() => vi.fn());

vi.mock('./subject/tenantScope', () => ({ probeTenantAuthorizationScope: probe }));
vi.mock('./subject/resolver', () => ({ resolveAuthorizationSubject: resolveSubject }));
vi.mock('./bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: resolveRules }));

import { createTicketReadScope, narrowTicketQueryToReadable } from './ticketReadAuthorization';

const TENANT = '11111111-1111-4111-8111-111111111111';
const knex = knexFactory({ client: 'pg' });

const internalUser = { user_id: 'u-1', tenant: TENANT, user_type: 'internal', roles: [] } as unknown as IUserWithRoles;
const clientUser = { user_id: 'u-2', tenant: TENANT, user_type: 'client', contact_id: null, roles: [] } as unknown as IUserWithRoles;

const subject = { tenant: TENANT, userId: 'u-1', roleIds: [], teamIds: ['team-1'], managedUserIds: [] };

function ticketsQuery() {
  return knex('tickets as t').where('t.tenant', TENANT).select('t.ticket_id');
}

describe('createTicketReadScope tenant fast path', () => {
  beforeEach(() => {
    probe.mockReset();
    resolveSubject.mockReset().mockResolvedValue(subject);
    resolveRules.mockReset().mockResolvedValue([]);
  });

  it('loads no subject for an MSP reader when no bundle or resolver can narrow, and adds no predicate', async () => {
    probe.mockResolvedValue({ publishedAssignments: false, portfolios: false, resolverSubjects: false });

    const scope = await createTicketReadScope(knex, TENANT, internalUser);

    expect(resolveSubject).not.toHaveBeenCalled();
    expect(resolveRules).not.toHaveBeenCalled();
    expect(scope.subject).toBeNull();
    expect(scope.rules).toEqual([]);

    const query = ticketsQuery();
    const before = query.toSQL().sql;
    await narrowTicketQueryToReadable(knex, scope, query);
    expect(query.toSQL().sql).toBe(before);
  });

  it('resolves the subject and rules when the tenant has a published bundle assignment', async () => {
    probe.mockResolvedValue({ publishedAssignments: true, portfolios: false, resolverSubjects: false });

    const scope = await createTicketReadScope(knex, TENANT, internalUser);

    expect(resolveSubject).toHaveBeenCalledTimes(1);
    expect(resolveRules).toHaveBeenCalledTimes(1);
    expect(scope.subject).toBe(subject);
  });

  it('resolves the subject when a built-in resolver may have a subject in the tenant', async () => {
    probe.mockResolvedValue({ publishedAssignments: false, portfolios: false, resolverSubjects: true });

    const scope = await createTicketReadScope(knex, TENANT, internalUser);

    expect(resolveSubject).toHaveBeenCalledTimes(1);
    expect(scope.subject).toBe(subject);
  });

  it('never takes the fast path for a client reader: contact visibility still narrows the query', async () => {
    probe.mockResolvedValue({ publishedAssignments: false, portfolios: false, resolverSubjects: false });

    const scope = await createTicketReadScope(knex, TENANT, clientUser);

    expect(resolveSubject).toHaveBeenCalledTimes(1);
    expect(scope.subject).not.toBeNull();
    expect(scope.contactVisibility).toBeNull();

    const query = ticketsQuery();
    const before = query.toSQL().sql;
    await narrowTicketQueryToReadable(knex, scope, query);
    expect(query.toSQL().sql).not.toBe(before);
  });
});
