import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import {
  registerBuiltinRuleResolver,
  unregisterBuiltinRuleResolver,
} from '@alga-psa/authorization/kernel';
import type { ITicketListFilters, IUserWithRoles } from '@alga-psa/types';
import {
  getConsolidatedTicketListData,
  getTicketFormOptions,
} from '@alga-psa/tickets/actions/optimizedTicketActions';

const request = vi.hoisted(() => ({
  trx: null as Knex.Transaction | null,
  user: null as IUserWithRoles | null,
  clientRead: true,
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: request.trx, tenant: request.user!.tenant }),
  getConnection: async () => request.trx,
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) =>
    action(request.user, { tenant: request.user!.tenant }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: async (_user: IUserWithRoles, resource: string) =>
    resource === 'ticket' || (resource === 'client' && request.clientRead),
}));

const protectedClient = randomUUID();
const permittedClient = randomUUID();
const resolverId = 'ticket-client-tag-record-denial-test';

function tag(label: string) {
  return { tag_id: randomUUID(), tag_text: label };
}

const protectedTag = tag('Protected client mapping');
const referencedProtectedTag = tag('Protected client mapping with a reference');
const sharedTag = tag('Shared client tag');
const permittedTag = tag('Permitted client tag');
const referenceOnlyTag = tag('Client tag retained by a reference');
const ticketTag = tag('Permitted ticket filter');
const foreignTag = tag('Foreign tenant client tag');

const filters: ITicketListFilters = {
  boardFilterState: 'all', statusId: 'all', showOpenOnly: false, bundleView: 'individual',
};

const entryPoints = {
  initial: () => getConsolidatedTicketListData(filters, 1, 10),
  refresh: async () => ({ options: await getTicketFormOptions() }),
};

describe('Tickets client tag catalog', () => {
  let db: Knex;
  let trx: Knex.Transaction;
  let tenant: string;
  let boardId: string;

  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false });
  }, 120_000);

  beforeEach(async () => {
    trx = await db.transaction();
    tenant = await createTenant(trx, 'Ticket tag catalog test');
    const userId = await createUser(trx, tenant, { user_type: 'internal' });
    request.trx = trx;
    request.user = { user_id: userId, user_type: 'internal', tenant, roles: [] } as unknown as IUserWithRoles;
    request.clientRead = true;

    await trx('clients').insert([
      { tenant, client_id: protectedClient, client_name: 'Protected client' },
      { tenant, client_id: permittedClient, client_name: 'Permitted client' },
    ]);
    boardId = randomUUID();
    const priorityId = randomUUID();
    const statusId = randomUUID();
    const ticketId = randomUUID();
    await trx('boards').insert({ tenant, board_id: boardId, board_name: 'Permitted board' });
    await trx('priorities').insert({ tenant, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket', created_by: userId });
    await trx('statuses').insert({ tenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', order_number: 10, created_by: userId });
    await trx('tickets').insert({
      tenant, ticket_id: ticketId, ticket_number: 'CATALOG-1', title: 'Visible ticket',
      client_id: permittedClient, board_id: boardId, priority_id: priorityId, status_id: statusId, entered_by: userId,
    });

    await trx('tag_definitions').insert([
      ...[protectedTag, referencedProtectedTag, sharedTag, permittedTag, referenceOnlyTag]
        .map((definition) => ({ ...definition, tenant, tagged_type: 'client' })),
      { ...ticketTag, tenant, tagged_type: 'ticket' },
    ]);
    await trx('tag_mappings').insert([
      ...[protectedTag, referencedProtectedTag, sharedTag]
        .map(({ tag_id }) => ({ tag_id, tenant, tagged_id: protectedClient, tagged_type: 'client' })),
      ...[sharedTag, permittedTag]
        .map(({ tag_id }) => ({ tag_id, tenant, tagged_id: permittedClient, tagged_type: 'client' })),
      { tag_id: ticketTag.tag_id, tenant, tagged_id: ticketId, tagged_type: 'ticket' },
    ]);
    await trx('tag_references').insert([referencedProtectedTag, referenceOnlyTag].map(({ tag_id }) => ({
      tag_id, tenant, referrer_type: 'tag_display_rule', referrer_id: randomUUID(),
    })));

    const foreignTenant = await createTenant(trx, 'Foreign ticket tag catalog test');
    await trx('tag_definitions').insert({ ...foreignTag, tenant: foreignTenant, tagged_type: 'client' });
    await trx('tag_references').insert({
      tag_id: foreignTag.tag_id, tenant: foreignTenant, referrer_type: 'tag_display_rule', referrer_id: randomUUID(),
    });
  });

  afterEach(async () => {
    unregisterBuiltinRuleResolver(resolverId);
    await trx?.rollback();
  });

  afterAll(async () => {
    await db?.destroy();
  });

  async function restrictClients(selectedClientIds: string[], redactedFields?: string[]) {
    const actorUserId = request.user!.user_id;
    const bundle = await createAuthorizationBundle(trx, { tenant, name: 'Client catalog policy', actorUserId });
    await upsertBundleRule(trx, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId,
      resourceType: 'client', action: 'read', templateKey: 'selected_clients',
      ...(redactedFields ? { constraintKey: 'hide_sensitive_fields' as const } : {}),
      config: { selectedClientIds, redactedFields },
    });
    await publishBundleRevision(trx, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId });
    await createBundleAssignment(trx, {
      tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: actorUserId, actorUserId,
    });
  }

  describe.each(Object.entries(entryPoints))('%s payload', (_entryPoint, load) => {
    async function expectTags(visible: ReturnType<typeof tag>[], hidden: ReturnType<typeof tag>[]) {
      const serialized = JSON.stringify(await load());
      const { options } = JSON.parse(serialized);
      expect(options?.clientTagDefinitions).toBeInstanceOf(Array);
      for (const definition of [...hidden, foreignTag]) {
        expect(serialized.includes(definition.tag_id), `${definition.tag_text} ID is serialized`).toBe(false);
        expect(serialized.includes(definition.tag_text), `${definition.tag_text} label is serialized`).toBe(false);
      }
      expect(options.clientTagDefinitions).toEqual(expect.arrayContaining(visible.map((definition) => expect.objectContaining(definition))));
      expect(options.clientTagDefinitions).toHaveLength(visible.length);
      expect(options.tags).toContainEqual(expect.objectContaining(ticketTag));
      expect(options.boardOptions).toContainEqual(expect.objectContaining({ board_id: boardId }));
    }

    it.each(['fields.tags', 'tags', 'fields.*', 'client.displayTags'])('respects the %s restriction', async (field) => {
      await restrictClients([protectedClient, permittedClient], [field]);
      await expectTags([], [protectedTag, referencedProtectedTag, sharedTag, permittedTag, referenceOnlyTag]);
    });

    it('keeps a shared tag through its in-scope association', async () => {
      await restrictClients([permittedClient]);
      await expectTags([sharedTag, permittedTag], [protectedTag, referencedProtectedTag, referenceOnlyTag]);
    });

    it('honors the record decision even when the client passes the SQL scope', async () => {
      registerBuiltinRuleResolver({
        id: resolverId,
        appliesTo: ({ subject }) => subject.userId === request.user!.user_id,
        resolveRules: ({ record }) => [{
          id: 'client-record-rule', resource: 'client', action: 'read',
          templateKey: 'selected_clients',
          selectedClientIds: record?.id === protectedClient ? [permittedClient] : [protectedClient, permittedClient],
        }],
      });
      await expectTags([sharedTag, permittedTag], [protectedTag, referencedProtectedTag, referenceOnlyTag]);
    });

    it('requires coarse client read', async () => {
      request.clientRead = false;
      await expectTags([], [protectedTag, referencedProtectedTag, sharedTag, permittedTag, referenceOnlyTag]);
    });

    it('preserves mapped and reference-only definitions for an unrestricted reader', async () => {
      await expectTags([protectedTag, referencedProtectedTag, sharedTag, permittedTag, referenceOnlyTag], []);
    });
  });
});
