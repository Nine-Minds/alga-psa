/**
 * The API create gate for ticket documents when a request acts for a user through
 * a principal: both identities must hold each permission (alga-2026-0003765).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';

const grants = vi.hoisted(() => new Map<string, string[]>());

vi.mock('../../../lib/auth/rbac', () => ({
  hasPermission: async (user: { user_id: string }, resource: string, action: string) =>
    grants.get(user.user_id)?.includes(`${resource}:${action}`) ?? false,
}));
vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: async (userId: string) => ({ user_id: userId }),
}));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  runWithTenant: async (_tenant: string, work: () => Promise<unknown>) => work(),
}));

const {
  assertCanCreateTicketDocument,
  resolveApiTicketDocumentCreateGrants,
} = await import('../../../lib/api/services/documents/ticketDocumentCreateGate');

const context = { tenant: 'tenant-1', userId: 'user', user: { user_id: 'user' }, viaPrincipalUserId: 'principal' };
const gate = () => assertCanCreateTicketDocument(context, {} as Knex);
const refusal = { statusCode: 403, message: 'Permission denied: Cannot create documents' };

const GENERAL = ['document:create'];
const SCOPED = ['ticket_attachment:create', 'ticket:update'];

beforeEach(() => grants.clear());

describe('assertCanCreateTicketDocument acting for a user', () => {
  it.each([
    ['only the user holds document:create', GENERAL, []],
    ['only the principal holds document:create', [], GENERAL],
    ['the user holds the general grant and the principal the scoped one', GENERAL, SCOPED],
    ['the user holds the scoped grant and the principal the general one', SCOPED, GENERAL],
  ])('refuses when %s', async (_name, user, principal) => {
    grants.set('user', user);
    grants.set('principal', principal);
    await expect(gate()).rejects.toMatchObject(refusal);
  });

  it.each([
    ['document:create', GENERAL],
    ['ticket_attachment:create with ticket:update', SCOPED],
  ])('allows when both hold %s', async (_name, held) => {
    grants.set('user', held);
    grants.set('principal', held);
    await expect(gate()).resolves.toBeUndefined();
  });

  it('distinguishes general vs scoped grants in resolveApiTicketDocumentCreateGrants', async () => {
    grants.set('user', SCOPED);
    grants.set('principal', SCOPED);
    await expect(resolveApiTicketDocumentCreateGrants(context, {} as Knex)).resolves.toEqual({
      general: false,
      scoped: true,
    });

    grants.set('user', GENERAL);
    grants.set('principal', GENERAL);
    await expect(resolveApiTicketDocumentCreateGrants(context, {} as Knex)).resolves.toEqual({
      general: true,
      scoped: false,
    });
  });
});
