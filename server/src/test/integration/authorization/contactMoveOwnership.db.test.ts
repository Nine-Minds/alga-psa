import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { updateContactAs } from '@alga-psa/shared/models/contactMutationCommands';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { ensureClientDefaultBillingProfile } from '@alga-psa/shared/billingClients/billingProfiles';

import {
  CONTACT_MOVE_DIRECT_REFERENCES,
  CONTACT_MOVE_PARENT_REFERENCES,
} from '../../../../../shared/models/contactMoveReferences';

const delivery = vi.hoisted(() => ({ trx: null as Knex.Transaction | null, send: vi.fn(async () => true) }));

vi.mock('../../../lib/db/db', async (original) => ({
  ...(await original<typeof import('../../../lib/db/db')>()),
  getConnection: async () => delivery.trx!,
}));
vi.mock('../../../lib/db', async (original) => ({
  ...(await original<typeof import('../../../lib/db')>()),
  createTenantKnex: async () => ({ knex: delivery.trx!, tenant: fixture.tenant }),
}));
vi.mock('../../../lib/notifications/sendEventEmail', async (original) => ({
  ...(await original<typeof import('../../../lib/notifications/sendEventEmail')>()),
  sendEventEmail: delivery.send,
  resolveEventEmailLocale: async () => 'en',
}));
vi.mock('@alga-psa/notifications/lib/ticketEmailNotificationGate', () => ({
  readNotificationGate: async () => ({ kind: 'subtype-missing' }),
}));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getTenantDefaultLocale: async () => 'en',
}));

const migration = await import('../../../../migrations/20261227220000_enforce_ticket_contact_client.cjs');
const fixture = { tenant: '', userId: '', source: randomUUID(), target: randomUUID(), contactId: randomUUID() };
const { source, target, contactId } = fixture;
const fixtureTables = new Set(['contacts', 'client_invoice_copy_recipients']);
let db: Knex;

async function setup(trx: Knex.Transaction) {
  const { tenant, userId } = fixture;
  const insert = (table: string, data: Record<string, unknown>) => trx(table).insert({ tenant, ...data });
  await insert('clients', { client_id: source, client_name: 'Source' });
  await insert('clients', { client_id: target, client_name: 'Destination' });
  await insert('contacts', { contact_name_id: contactId, client_id: source, full_name: 'Requester', email: 'person@example.test' });
  return { insert, userId, tenant };
}

const rollback = new Error('test rollback');
async function isolated(test: (trx: Knex.Transaction) => Promise<void>) {
  try {
    await db.transaction(async (trx) => {
      await test(trx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

beforeAll(async () => {
  db = await createTestDbConnection({ runSeeds: false });
  fixture.tenant = await createTenant(db, 'Contact move test');
  fixture.userId = await createUser(db, fixture.tenant);
}, 900_000);
afterAll(async () => db?.destroy());

describe('contact ownership on the migrated schema', () => {
  it.each(['tickets', 'interactions', 'projects', 'project_task_comments', 'assets', 'billing_profile_contacts', 'documents', 'contract acceptance'] as const)(
    'T016/T029 refuses a move while %s refers to the contact',
    async (table) => isolated(async (trx) => {
      const { insert, userId, tenant } = await setup(trx);
      switch (table) {
        case 'tickets':
          await insert('tickets', { ticket_number: 'Move-1', client_id: source, contact_name_id: contactId });
          break;
        case 'interactions': {
          const type_id = randomUUID();
          await insert('interaction_types', { type_id, type_name: 'Call' });
          await insert('interactions', { type_id, user_id: userId, client_id: source, contact_name_id: contactId });
          break;
        }
        case 'projects': {
          const status = randomUUID();
          await insert('statuses', { status_id: status, name: 'Active', status_type: 'project', order_number: 1 });
          await insert('projects', { project_name: 'Project', project_number: 'Move-1', status, wbs_code: '1',
            client_id: source, contact_name_id: contactId });
          break;
        }
        case 'project_task_comments': {
          const status = randomUUID();
          const project_id = randomUUID();
          const phase_id = randomUUID();
          const task_id = randomUUID();
          const thread_id = randomUUID();
          const task_comment_id = randomUUID();
          await insert('statuses', { status_id: status, name: 'Active', status_type: 'project', order_number: 1 });
          await insert('projects', { project_id, project_name: 'Project', project_number: 'Move-2', status, wbs_code: '1', client_id: source });
          await insert('project_phases', { project_id, phase_id, phase_name: 'Phase', status: 'active', order_number: 1, wbs_code: '1.1' });
          await insert('project_tasks', { task_id, phase_id, task_name: 'Task', wbs_code: '1.1.1' });
          await insert('comment_threads', { thread_id, project_task_id: task_id, root_comment_id: task_comment_id, is_internal: false });
          await insert('project_task_comments', { task_comment_id, task_id, thread_id, note: '[]', contact_id: contactId, author_type: 'client', author_kind: 'contact', actor_display_name: 'Requester' });
          break;
        }
        case 'assets':
          await insert('assets', { asset_tag: 'Move-1', name: 'Device', status: 'active', client_id: source, contact_name_id: contactId });
          break;
        case 'billing_profile_contacts': {
          const profile = await ensureClientDefaultBillingProfile(trx, tenant, source);
          await insert('billing_profile_contacts', { billing_profile_id: profile, contact_name_id: contactId });
          break;
        }
        case 'documents': {
          const document_id = randomUUID();
          await insert('documents', { document_id, document_name: 'Client document', user_id: userId, created_by: userId, is_client_visible: true });
          await insert('document_associations', { document_id, entity_type: 'contact', entity_id: contactId });
          break;
        }
        case 'contract acceptance': {
          const contract_id = randomUUID();
          await insert('contracts', { contract_id, contract_name: 'Client terms', owner_client_id: source });
          await insert('acceptance_requests', {
            subject_kind: 'contract', subject_id: contract_id, contact_id: contactId,
            recipient_email: 'person@example.test', agreement_text: 'Terms', agreement_version: '1',
            agreement_hash: 'fixture', expires_at: new Date(Date.now() + 60_000),
          });
          break;
        }
      }
      await expect(ContactModel.updateContact(contactId, { client_id: target }, tenant, trx))
        .rejects.toThrow('still referenced by client records');
      await expect(trx('contacts').where({ tenant, contact_name_id: contactId }).first('client_id'))
        .resolves.toEqual({ client_id: source });
    }),
  );

  // Use projections of the migrated tables for the remaining rules. Their
  // unrelated foreign keys and required payload columns need no test fixtures.
  // Ordinary records in the cases above exercise the rule with those constraints.
  async function projectTable(trx: Knex.Transaction, table: string) {
    await trx.raw('CREATE TEMP TABLE ?? AS TABLE public.?? WITH NO DATA', [table, table]);
  }

  it.each(CONTACT_MOVE_DIRECT_REFERENCES)(
    'T029 protects the client ownership recorded in %s.%s',
    async (table, contactColumn, ownerColumn) => isolated(async (trx) => {
      const { tenant } = await setup(trx);
      await projectTable(trx, table);
      await trx(table).insert({ tenant, [contactColumn]: contactId, [ownerColumn]: source });
      await expect(ContactModel.updateContact(contactId, { client_id: target }, tenant, trx))
        .rejects.toThrow('still referenced by client records');
      await expect(trx('contacts').where({ tenant, contact_name_id: contactId }).first('client_id'))
        .resolves.toEqual({ client_id: source });
    }),
  );

  it.each(CONTACT_MOVE_PARENT_REFERENCES)(
    'T029 protects the contact reference in %s.%s through its parent',
    async (table, contactColumn, parent, key, ownerColumn) => isolated(async (trx) => {
      const { tenant } = await setup(trx);
      const parentId = randomUUID();
      await projectTable(trx, parent);
      await projectTable(trx, table);
      await trx(parent).insert({ tenant, [key]: parentId, [ownerColumn]: source });
      await trx(table).insert({ tenant, [key]: parentId, [contactColumn]: contactId });
      await expect(ContactModel.updateContact(contactId, { client_id: target }, tenant, trx))
        .rejects.toThrow('still referenced by client records');
      await expect(trx('contacts').where({ tenant, contact_name_id: contactId }).first('client_id'))
        .resolves.toEqual({ client_id: source });
    }),
  );

  it('T029 classifies every direct client-owned contact reference in the schema', async () => {
    const declared = new Set(CONTACT_MOVE_DIRECT_REFERENCES.map(([table, column]) => `${table}.${column}`));
    const { rows } = await db.raw(`
      SELECT cols.table_name, cols.column_name
        FROM information_schema.columns cols
       WHERE cols.table_schema = 'public' AND cols.data_type = 'uuid'
         AND cols.column_name ~ '(^|_)contact(_name)?_id$'
         AND EXISTS (
           SELECT 1 FROM information_schema.columns owner
            WHERE owner.table_schema = cols.table_schema AND owner.table_name = cols.table_name
              AND owner.column_name IN ('client_id', 'matched_client_id', 'owner_client_id')
         )
    `);
    const enterpriseWorkflowHistory = new Set(['entra_contact_reconciliation_queue.resolved_contact_id']);
    const unknown = rows.map(({ table_name, column_name }: { table_name: string; column_name: string }) =>
      `${table_name}.${column_name}`)
      .filter((reference: string) => !fixtureTables.has(reference.split('.')[0])
        && !declared.has(reference) && !enterpriseWorkflowHistory.has(reference));
    expect(unknown).toEqual([]);
  });

  it('T029 accounts for every foreign key to contacts in the schema', async () => {
    const blocking = new Set([
      ...CONTACT_MOVE_DIRECT_REFERENCES.map(([table]) => table),
      ...CONTACT_MOVE_PARENT_REFERENCES.map(([table]) => table),
      'project_task_comments', 'acceptance_requests',
    ]);
    // Removed or cleared by ContactModel.updateContact in the move transaction.
    const cleanedOnMove = ['client_invoice_copy_recipients', 'client_portal_visibility_group_contacts',
      'contact_locations', 'contacts'];
    // Belongs to the person, or is a record of what already happened: not owned by the contact's client.
    const notClientOwned = ['acceptance_decisions', 'contact_additional_email_addresses', 'contact_phone_numbers',
      'marketing_contact_state', 'marketing_sequence_enrollments', 'marketing_suppressions', 'portal_invitations', 'users'];
    const { rows } = await db.raw(`
      SELECT DISTINCT conrelid::regclass::text AS name FROM pg_constraint
       WHERE contype = 'f' AND confrelid = 'public.contacts'::regclass ORDER BY 1
    `);
    expect(rows.map((row: { name: string }) => row.name)
      .filter((name: string) => !blocking.has(name) && !cleanedOnMove.includes(name) && !notClientOwned.includes(name)))
      .toEqual([]);
  });

  async function joinGroup({ insert }: Awaited<ReturnType<typeof setup>>) {
    const group_id = randomUUID();
    await insert('client_portal_visibility_groups', { group_id, client_id: source, name: 'Source approvers' });
    await insert('client_portal_visibility_group_contacts', { group_id, contact_name_id: contactId });
    return group_id;
  }
  const moveAs = (trx: Knex.Transaction) => updateContactAs(trx, {
    tenant: fixture.tenant, user: { user_id: fixture.userId, user_type: 'internal' } as never, contactId,
    source: 'rest_api', destination: { clientId: target }, updatedFieldKeys: ['client_id'],
    prepare: () => ({ client_id: target }),
  });

  it('T029 a move leaves the old client\'s contact groups and audits who moved the contact', async () =>
    isolated(async (trx) => {
      const context = await setup(trx);
      const groupId = await joinGroup(context);
      await expect(moveAs(trx)).resolves.toMatchObject({ client_id: target, removedGroups: [{ group_id: groupId }] });
      await expect(trx('client_portal_visibility_group_contacts').where({ tenant: context.tenant })).resolves.toEqual([]);
      const audit = await trx('audit_logs')
        .where({ tenant: context.tenant, operation: 'contact_group_removed_on_client_change', record_id: contactId })
        .first();
      expect(audit.user_id).toBe(context.userId);
      expect(audit.details).toMatchObject({ source: 'rest_api', previous_client_id: source, new_client_id: target });
    }),
  );

  it('T029 a refused move leaves the contact groups untouched', async () =>
    isolated(async (trx) => {
      const context = await setup(trx);
      const groupId = await joinGroup(context);
      await context.insert('tickets', { ticket_number: 'Move-blocker', client_id: source, contact_name_id: contactId });
      await expect(moveAs(trx)).rejects.toThrow('still referenced by client records');
      await expect(trx('client_portal_visibility_group_contacts').where({ tenant: context.tenant }).pluck('group_id'))
        .resolves.toEqual([groupId]);
    }),
  );

  it('T016 allows a move with only contact-owned avatar references', async () => isolated(async (trx) => {
    const { insert, userId, tenant } = await setup(trx);
    const document_id = randomUUID();
    await insert('documents', { document_id, document_name: 'Avatar', user_id: userId, created_by: userId });
    await insert('document_associations', { document_id, entity_type: 'contact', entity_id: contactId, is_entity_logo: true });
    await expect(ContactModel.updateContact(contactId, { client_id: target }, tenant, trx))
      .resolves.toMatchObject({ client_id: target });
  }));

  it('T017 repairs a mismatch, leaves null contacts alone, validates the key and can be rerun', async () =>
    isolated(async (trx) => {
      const { insert, tenant } = await setup(trx);
      await migration.down(trx);
      await insert('tickets', { ticket_number: 'Invalid', client_id: target, contact_name_id: contactId });
      await insert('tickets', { ticket_number: 'Without contact', client_id: source });
      await insert('tickets', { ticket_number: 'Matching', client_id: source, contact_name_id: contactId });
      await migration.up(trx);
      await migration.up(trx);
      const rows = await trx('tickets').where({ tenant }).select('ticket_number', 'contact_name_id').orderBy('ticket_number');
      expect(rows).toEqual([
        { ticket_number: 'Invalid', contact_name_id: null },
        { ticket_number: 'Matching', contact_name_id: contactId },
        { ticket_number: 'Without contact', contact_name_id: null },
      ]);

      const invalidWrite = (write: (nested: Knex.Transaction) => Promise<unknown>) =>
        expect(trx.transaction(async (nested) => {
          await write(nested);
          await nested.raw('SET CONSTRAINTS tickets_contact_same_client_fk IMMEDIATE');
        })).rejects.toMatchObject({ code: '23503' });
      await invalidWrite((nested) => nested('tickets').insert({
        tenant, ticket_number: 'Bad insert', client_id: target, contact_name_id: contactId,
      }));
      await invalidWrite((nested) => nested('tickets').where({ tenant, ticket_number: 'Matching' }).update({ client_id: target }));
      const constraint = await trx('pg_constraint').where({ conname: 'tickets_contact_same_client_fk' }).first('convalidated');
      expect(constraint?.convalidated).toBe(true);
    }),
  );

  it.each([
    'handleTicketCreated', 'handleTicketUpdated', 'handleTicketAssigned',
    'handleTicketCommentAdded', 'handleTicketClosed', 'handleAccumulatedTicketUpdates',
  ] as const)('T018/T030 %s sends requester email only for a matching client', async (handler) =>
    isolated(async (trx) => {
      const { insert, tenant, userId } = await setup(trx);
      const { ticketEmailSubscriberTestHarness: queries } = await import('../../../lib/eventBus/subscribers/ticketEmailSubscriber');
      const good = randomUUID();
      const bad = randomUUID();
      await migration.down(trx);
      const teamId = randomUUID();
      await insert('teams', { team_id: teamId, team_name: 'Support', manager_id: userId });
      for (const [ticketId, clientId] of [[good, source], [bad, target]]) {
        await insert('tickets', {
          ticket_id: ticketId, ticket_number: ticketId, title: 'Printer offline', client_id: clientId,
          contact_name_id: contactId, entered_at: new Date(Date.now() - 600_000),
        });
      }
      const send = async (ticketId: string) => {
        const changes = { title: { old: 'Printer', new: 'Printer offline' } };
        const payload = { tenantId: tenant, ticketId, actorUserId: userId, changes, assignedTeamId: teamId };
        if (handler === 'handleAccumulatedTicketUpdates') {
          await queries[handler]({
            tenantId: tenant, ticketId, eventType: 'TICKET_UPDATED',
            accumulatedEvents: [{ eventType: 'TICKET_UPDATED', userId, payload, timestamp: Date.now() }],
          } as Parameters<typeof queries.handleAccumulatedTicketUpdates>[0]);
          return;
        }
        const comment = { content: 'Public reply', author: 'Agent', isInternal: false };
        const eventTypes = {
          handleTicketCreated: 'TICKET_CREATED', handleTicketUpdated: 'TICKET_UPDATED',
          handleTicketAssigned: 'TICKET_ASSIGNED', handleTicketCommentAdded: 'TICKET_COMMENT_ADDED',
          handleTicketClosed: 'TICKET_CLOSED',
        };
        await queries[handler]({ id: randomUUID(), eventType: eventTypes[handler], payload: { ...payload, comment } } as never);
      };
      delivery.trx = trx;
      delivery.send.mockClear();
      try {
        await send(bad);
        expect(delivery.send).not.toHaveBeenCalledWith(expect.objectContaining({ to: 'person@example.test' }));
        await send(good);
        expect(delivery.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'person@example.test' }));
      } finally {
        delivery.trx = null;
      }
    }),
  );

  it.each([
    ['direct requester', source, null, true],
    ['direct requester with wrong contact owner', target, null, false],
    ['same-client child requester', source, source, true],
    ['child requester with wrong contact owner', target, target, false],
    ['child ticket from another client', source, target, false],
  ] as const)('T030 checks a public comment attachment audience for %s', async (_name, clientId, childClientId, admitted) =>
    isolated(async (trx) => {
      const { insert, tenant, userId } = await setup(trx);
      const { resolveCommentEmailAudience } = await import('../../../lib/notifications/ticketCommentEmailAudience');
      const ticketId = randomUUID();
      const threadId = randomUUID();
      const commentId = randomUUID();
      await migration.down(trx);
      await insert('tickets', {
        ticket_id: ticketId, ticket_number: 'Audience master', client_id: clientId,
        contact_name_id: childClientId ? null : contactId,
      });
      if (childClientId) {
        await insert('tickets', {
          ticket_number: 'Audience child', master_ticket_id: ticketId,
          client_id: childClientId, contact_name_id: contactId,
        });
      }
      await insert('comment_threads', { thread_id: threadId, ticket_id: ticketId, root_comment_id: commentId });
      await insert('comments', {
        ticket_id: ticketId, thread_id: threadId, comment_id: commentId, user_id: userId,
        author_type: 'internal', note: '[]', publish_state: 'published', is_internal: false, is_resolution: false,
      });
      await expect(resolveCommentEmailAudience(trx, tenant, ticketId, commentId, 'person@example.test'))
        .resolves.toEqual({ admitted, internalReader: false });
    }),
  );

  it('T030 resolves a comment author contact only for the ticket client', async () =>
    isolated(async (trx) => {
      const { insert, tenant } = await setup(trx);
      const { ticketEmailSubscriberTestHarness: queries } = await import('../../../lib/eventBus/subscribers/ticketEmailSubscriber');
      const author = await createUser(trx, tenant, { user_type: 'client', contact_id: contactId });
      for (const clientId of [source, target]) {
        const ticketId = randomUUID();
        const threadId = randomUUID();
        const commentId = randomUUID();
        await insert('tickets', { ticket_id: ticketId, ticket_number: ticketId, client_id: clientId });
        await insert('comment_threads', { ticket_id: ticketId, thread_id: threadId, root_comment_id: commentId });
        await insert('comments', {
          ticket_id: ticketId, thread_id: threadId, comment_id: commentId, user_id: author,
          author_type: 'client', note: '[]', is_internal: false, is_resolution: false,
        });
        await expect(queries.fetchTicketCommentAuthorForEmail(trx, tenant, ticketId, clientId, commentId))
          .resolves.toMatchObject({
            comment_contact_id: clientId === source ? contactId : null,
            comment_contact_email: clientId === source ? 'person@example.test' : null,
          });
      }
    }),
  );

  it.each(['handleTicketCommentAdded', 'handleTicketClosed'] as const)('T030 %s resolves full and bundled notification contacts only when the client matches', async (handler) =>
    isolated(async (trx) => {
      const { insert, tenant, userId } = await setup(trx);
      const { ticketEmailSubscriberTestHarness: queries } = await import('../../../lib/eventBus/subscribers/ticketEmailSubscriber');
      const master = randomUUID();
      const good = randomUUID();
      const bad = randomUUID();
      await migration.down(trx);
      await insert('tickets', { ticket_id: master, ticket_number: 'Master', client_id: source });
      await insert('tickets', { ticket_id: good, ticket_number: 'Good', client_id: source, contact_name_id: contactId, master_ticket_id: master });
      await insert('tickets', { ticket_id: bad, ticket_number: 'Bad', client_id: target, contact_name_id: contactId, master_ticket_id: master });
      await expect(queries.fetchTicketForEmail(trx, tenant, good)).resolves.toMatchObject({ contact_email: 'person@example.test' });
      await expect(queries.fetchTicketForEmail(trx, tenant, bad)).resolves.toMatchObject({ contact_email: null, contact_name: null, contact_phone: null });
      expect(await queries.fetchBundleChildTicketsForEmail(trx, tenant, master)).toEqual(expect.arrayContaining([
        expect.objectContaining({ ticket_id: good, contact_email: 'person@example.test' }),
        expect.objectContaining({ ticket_id: bad, contact_email: null, contact_name: null, contact_phone: null }),
      ]));

      delivery.trx = trx;
      delivery.send.mockClear();
      try {
        const payload = { tenantId: tenant, ticketId: master, actorUserId: userId,
          comment: { content: 'A public bundle update', author: 'Agent', isInternal: false } };
        await queries[handler]({
          id: randomUUID(), eventType: handler === 'handleTicketClosed' ? 'TICKET_CLOSED' : 'TICKET_COMMENT_ADDED', payload,
        } as never);
        expect(delivery.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'person@example.test', entityId: good }));
        expect(delivery.send).not.toHaveBeenCalledWith(expect.objectContaining({ entityId: bad }));
      } finally {
        delivery.trx = null;
      }
    }),
  );
});
