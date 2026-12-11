import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// resolveSearchPrincipal is the principal every app_search_index reader uses
// (searchAppAction, searchAppTypeaheadAction, ApiSearchController, smart search, and the chat
// search tool). It carries client/board restrictions, intersects act-as subjects, preserves
// apiKeyId, and fails closed on scope-resolution faults.

const mocks = vi.hoisted(() => ({
  resolveSearchAclPrincipal: vi.fn(),
  resolveReadableScope: vi.fn(),
}));

vi.mock('@alga-psa/search/acl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/search/acl')>()),
  resolveSearchAclPrincipal: mocks.resolveSearchAclPrincipal,
}));

vi.mock('@alga-psa/authorization/subject', () => ({
  resolveReadableScope: mocks.resolveReadableScope,
}));

vi.mock('@alga-psa/search/index', () => ({ registeredObjectTypes: () => [] }));

import { intersectClientAccess, resolveSearchPrincipal } from '@alga-psa/search/runAppSearch';

const knex = { fake: 'knex' } as any;
const internalUser = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' } as any;
const clientUser = { user_id: 'user-2', tenant: 'tenant-1', user_type: 'client', clientId: 'client-1' } as any;

describe('resolveSearchPrincipal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveSearchAclPrincipal.mockImplementation(async (_knex, user, clientAccess) => ({
      userId: user.user_id,
      tenant: user.tenant,
      permissions: user.user_id === 'svc-1' ? ['ticket:read'] : ['ticket:read', 'client:read'],
      roles: ['role-1'],
      isInternal: user.user_type !== 'client',
      canSearchTicketOrigins: true,
      clientAccess,
      policySubjects: [{ user, hasPolicyRules: clientAccess.mode !== 'all' }],
    }));
  });

  it('narrows a client-restricted internal user by resource, with their boards', async () => {
    mocks.resolveReadableScope.mockResolvedValue({
      clientIdsByResource: { ticket: ['client-a'], project: null, client: ['client-a', 'client-b'] },
      boardIds: ['board-1'],
    });

    const principal = await resolveSearchPrincipal(knex, 'tenant-1', internalUser);

    expect(mocks.resolveReadableScope).toHaveBeenCalledWith(knex, expect.objectContaining({ tenant: 'tenant-1', user: internalUser }));
    expect(mocks.resolveSearchAclPrincipal).toHaveBeenCalledWith(knex, internalUser, {
      mode: 'by_resource',
      clientIdsByResource: { ticket: ['client-a'], client: ['client-a', 'client-b'] },
      boardIds: ['board-1'],
    }, expect.anything());
    expect(principal.clientAccess.mode).toBe('by_resource');
  });

  it('leaves an unrestricted internal user in the all mode', async () => {
    mocks.resolveReadableScope.mockResolvedValue({ clientIdsByResource: { ticket: null }, boardIds: null });

    await resolveSearchPrincipal(knex, 'tenant-1', internalUser);

    expect(mocks.resolveSearchAclPrincipal).toHaveBeenCalledWith(knex, internalUser, { mode: 'all' }, expect.anything());
  });

  it('scopes a client-portal user to their own client without loading rules', async () => {
    await resolveSearchPrincipal(knex, 'tenant-1', clientUser);

    expect(mocks.resolveReadableScope).not.toHaveBeenCalled();
    expect(mocks.resolveSearchAclPrincipal).toHaveBeenCalledWith(knex, clientUser, { mode: 'scoped', clientIds: ['client-1'] }, expect.anything());
  });

  it('T012 fails closed when scope resolution throws a rule-load fault', async () => {
    mocks.resolveReadableScope.mockRejectedValue(new Error('bundle DB connection failed'));

    const principal = await resolveSearchPrincipal(knex, 'tenant-1', internalUser);

    expect(principal.scopeFault).toBe(true);
    expect(principal.clientAccess).toEqual({ mode: 'denied' });
    expect(principal.permissions).toEqual([]);
    expect(mocks.resolveSearchAclPrincipal).not.toHaveBeenCalled();
  });

  it('T012 intersects permissions, client scopes, boards, and policySubjects for act-as contexts', async () => {
    const svcUser = { user_id: 'svc-1', tenant: 'tenant-1', user_type: 'service' } as any;
    mocks.resolveReadableScope
      .mockResolvedValueOnce({
        clientIdsByResource: { ticket: ['client-a', 'client-b'], client: ['client-a', 'client-b'] },
        boardIds: ['board-1', 'board-2'],
      })
      .mockResolvedValueOnce({
        clientIdsByResource: { ticket: ['client-a'], client: null },
        boardIds: ['board-2'],
      });

    const principal = await resolveSearchPrincipal(knex, 'tenant-1', {
      user: internalUser,
      apiKeyId: 'key-123',
      viaPrincipalUserId: 'svc-1',
      viaPrincipalUser: svcUser,
    });

    // apiKeyId is stamped onto the acting service principal passed to resolveReadableScope.
    expect(mocks.resolveReadableScope).toHaveBeenNthCalledWith(
      2,
      knex,
      expect.objectContaining({
        user: expect.objectContaining({ user_id: 'svc-1', apiKeyId: 'key-123', api_key_id: 'key-123' }),
      }),
    );
    expect(principal.permissions).toEqual(['ticket:read']);
    expect(principal.clientAccess).toMatchObject({
      mode: 'by_resource',
      clientIdsByResource: { ticket: ['client-a'], client: ['client-a', 'client-b'] },
      boardIds: ['board-2'],
    });
    expect(principal.policySubjects).toHaveLength(2);
  });

  it('T012 intersectClientAccess propagates denied and closedBaseline safely', () => {
    expect(intersectClientAccess({ mode: 'denied' }, { mode: 'all' })).toEqual({ mode: 'denied' });
    expect(
      intersectClientAccess(
        { mode: 'by_resource', clientIdsByResource: { ticket: ['a', 'b'] } },
        { mode: 'by_resource', clientIdsByResource: { ticket: ['b'] }, closedBaseline: true },
      ),
    ).toMatchObject({
      mode: 'by_resource',
      closedBaseline: true,
      clientIdsByResource: expect.objectContaining({ ticket: ['b'], invoice: [] }),
    });
  });

  it('T012 verifies every search consumer routes through the shared principal builder (no duplicate typeahead principal)', () => {
    const repoRoot = resolve(__dirname, '../../../..');
    const searchActionsSrc = readFileSync(resolve(repoRoot, 'server/src/lib/actions/searchActions.ts'), 'utf8');
    expect(searchActionsSrc).toContain('runAppSearch');
    expect(searchActionsSrc).toContain('runAppTypeaheadSearch');
    expect(searchActionsSrc).not.toContain('resolveSearchAclPrincipal');

    const apiControllerSrc = readFileSync(resolve(repoRoot, 'server/src/lib/api/controllers/ApiSearchController.ts'), 'utf8');
    expect(apiControllerSrc).toContain('viaPrincipalUserId');
    expect(apiControllerSrc).toContain('apiKeyId');

    const ticketSmartSrc = readFileSync(resolve(repoRoot, 'ee/server/src/services/smartSearch/entities/ticket.ts'), 'utf8');
    expect(ticketSmartSrc).toContain('resolveSearchPrincipal');

    const projectSmartSrc = readFileSync(resolve(repoRoot, 'ee/server/src/services/smartSearch/entities/project.ts'), 'utf8');
    expect(projectSmartSrc).toContain('resolveSearchPrincipal');

    const chatSrc = readFileSync(resolve(repoRoot, 'ee/server/src/services/chatCompletionsService.ts'), 'utf8');
    expect(chatSrc).toContain('resolveSearchPrincipal');
    expect(chatSrc).toContain('buildAuthorizedSearchIndex');

    // F019: verify backfill enqueue path exists for both EE and CE on boot.
    const jobsBootSrc = readFileSync(resolve(repoRoot, 'server/src/lib/jobs/initializeScheduledJobs.ts'), 'utf8');
    expect(jobsBootSrc).toContain('scheduleSearchClientScopeReindexJob');
    expect(jobsBootSrc.match(/enqueueSearchClientScopeReindex\(/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('T015 documents principal intersection in the OpenAPI GET /api/v1/search route description', () => {
    const repoRoot = resolve(__dirname, '../../../..');
    const openapiSrc = readFileSync(resolve(repoRoot, 'server/src/lib/api/openapi/routes/search.ts'), 'utf8');
    expect(openapiSrc.toLowerCase()).toContain('intersection');
    expect(openapiSrc.toLowerCase()).toContain('effective user');
    expect(openapiSrc.toLowerCase()).toContain('calling principal');
  });
});
