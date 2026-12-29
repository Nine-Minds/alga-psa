/** The same ticket comment and the same task edit, made through each entry point, say where they came from. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedProjectTask,
  grantPermissions,
  type ProjectTaskEventWorld,
} from '../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const session = vi.hoisted(() => ({ knex: null as any, tenant: '', user: null as any }));
const events = vi.hoisted(() => [] as Array<{ eventType: string; payload: any }>);
const jobs = vi.hoisted(() => [] as Array<{ name: string; data: any }>);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: session.knex, tenant: session.tenant })),
  getConnection: vi.fn(async () => session.knex),
}));
vi.mock('server/src/lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('server/src/lib/db/db')>()),
  getConnection: vi.fn(async () => session.knex),
}));
// The real withAuth (the shared setup replaces it), with somebody signed in.
vi.unmock('@alga-psa/auth');
vi.mock('../../../../packages/auth/src/lib/getCurrentUser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../packages/auth/src/lib/getCurrentUser')>()),
  getCurrentUser: vi.fn(async () => session.user),
  getCurrentUserWithRevocationCheck: vi.fn(async () => session.user),
}));
vi.mock('../../../../packages/auth/src/lib/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../packages/auth/src/lib/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  scheduleJobAt: vi.fn(async (name: string, data: any) => { jobs.push({ name, data }); return { jobId: uuidv4() }; }),
}));
// Stands in for the bus, which fills the origin in with the same function just before it sends.
const recorder = vi.hoisted(() => async () => {
  const { withCurrentWriteOrigin } = await import('@alga-psa/db/writeOrigin');
  const { buildWorkflowPayload } = await import('@alga-psa/event-schemas');
  const record = vi.fn(async ({ eventType, payload, ctx }: any) => {
    events.push({ eventType, payload: withCurrentWriteOrigin(ctx ? buildWorkflowPayload(payload, ctx) : payload) });
  });
  return {
    publishEvent: record, publishWorkflowEvent: record, publishStoredWorkflowEvent: record, publishBuiltWorkflowPayload: record,
    publishNonCatalogWorkflowEvent: record, publishNonCatalogEventByName: record, publishUnregisteredEventType: record,
  };
});
vi.mock('@alga-psa/event-bus/publishers', recorder);
vi.mock('server/src/lib/eventBus/publishers', recorder);

import { runWithWriteOrigin } from '@alga-psa/db/writeOrigin';
import { EventSchemas } from '@alga-psa/event-schemas';
import { runWithApiContext } from '../../lib/api/middleware/apiWriteOrigin';
import { ProjectService } from '../../lib/api/services/ProjectService';
import { TicketService } from '../../lib/api/services/TicketService';
import { buildTicketWebhookPayload } from '../../lib/eventBus/subscribers/webhook/webhookTicketPayload';
import { buildProjectTaskWebhookPayload } from '../../lib/eventBus/subscribers/webhook/webhookProjectPayload';
import { dispatchInboundWebhookHandler } from '../../lib/inboundWebhooks/dispatcher';
import { publishScheduledCommentHandler } from '../../lib/jobs/handlers/publishScheduledCommentHandler';
import { buildIdsOnlyPayload } from '../../lib/webhooks/idsOnlyPayload';
import { applyPayloadAllowlist } from '../../lib/webhooks/payloadFields';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { writeEntityMapping } from '@alga-psa/shared/inboundWebhooks/externalEntityMappings';
import { updateTaskWithChecklist } from '../../../../packages/projects/src/actions/projectTaskActions';
import { createComment } from '../../../../packages/tickets/src/actions/comment-actions/commentActions';

const SLUG = 'looking-glass';
const note = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Off with their heads', styles: {} }] }]);

describe('origin of ticket and project task changes', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;
  let ticketId: string;
  let openStatusId: string;
  let waitingStatusId: string;
  let taskId: string;
  let tickets: TicketService;
  let projects: ProjectService;

  const row = (table: string, values: Record<string, unknown>) => db(table).insert({ tenant: world.tenant, ...values });
  const only = (type: string) => {
    const found = events.filter((event) => event.eventType === type);
    expect(found, `${type} in ${events.map((event) => event.eventType)}`).toHaveLength(1);
    return found[0].payload;
  };
  const originOf = (type: string) => only(type).origin;
  /** The event as a consumer gets it: anything its schema does not declare is gone. */
  const consumed = (eventType: string) =>
    (EventSchemas as any)[eventType].parse({ id: uuidv4(), timestamp: new Date().toISOString(), eventType, payload: only(eventType) });

  beforeAll(async () => {
    db = await createTestDbConnection();
    session.knex = db;
    world = await createProjectTaskEventWorld(db);
    session.tenant = world.tenant;
    session.user = world.user;
    // The service makes the record-level project decision itself, so its caller needs the grants a REST caller has.
    await grantPermissions(db, world.tenant, world.alice, [
      { resource: 'project', action: 'read' },
      { resource: 'project', action: 'update' },
    ]);

    const [boardId, priorityId] = [uuidv4(), uuidv4()];
    [ticketId, openStatusId, waitingStatusId] = [uuidv4(), uuidv4(), uuidv4()];
    await row('boards', { board_id: boardId, board_name: 'Croquet' });
    for (const [index, [statusId, name]] of [[openStatusId, 'Open'], [waitingStatusId, 'Waiting']].entries()) {
      await row('statuses', { board_id: boardId, status_id: statusId, name, status_type: 'ticket', is_closed: false, order_number: index + 1 });
    }
    await row('priorities', { priority_id: priorityId, priority_name: 'Normal', color: '#808080', order_number: 1, created_by: world.alice });
    await row('tickets', {
      ticket_id: ticketId, ticket_number: 'WO-1', title: 'Tarts are missing', client_id: world.clientId, board_id: boardId,
      status_id: openStatusId, priority_id: priorityId, entered_at: new Date(), updated_at: new Date(),
    });

    tickets = new TicketService();
    vi.spyOn(tickets as any, 'getKnex').mockResolvedValue({ knex: db, tenant: world.tenant });
    projects = new ProjectService();
    vi.spyOn(projects as any, 'getDbForContext').mockResolvedValue(db);
  }, 600_000);

  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(async () => {
    taskId = await seedProjectTask(db, world);
    events.length = 0;
    jobs.length = 0;
  });

  it('names the app for a signed-in user', async () => {
    expect(await createComment({ ticket_id: ticketId, user_id: world.alice, author_type: 'internal', note, is_internal: false, is_resolution: false } as any)).toEqual(expect.any(String));
    await updateTaskWithChecklist(taskId, { task_name: 'Painted in the app' });
    expect(originOf('TICKET_COMMENT_ADDED')).toEqual({ kind: 'ui' });
    expect(originOf('PROJECT_TASK_UPDATED')).toEqual({ kind: 'ui' });
  });

  it.each([
    ['an API key', () => ({ apiKeyId: 'key-1' }), () => ({ kind: 'api_key', id: 'key-1' })],
    ['a service principal as itself', () => ({ apiKeyId: 'key-2', principal: { kind: 'service', userId: world.bob } }), () => ({ kind: 'service_principal', id: world.bob })],
    ['a service principal acting for a user', () => ({ apiKeyId: 'key-2', viaPrincipalUserId: world.bob }), () => ({ kind: 'service_principal', id: world.bob })],
  ])('names %s', async (label, credential, expected) => {
    const origin = expected();
    const context = { tenant: world.tenant, userId: world.alice, user: world.user } as any;
    await runWithApiContext({ ...context, ...credential() }, async () => {
      await tickets.addComment(ticketId, { comment_text: 'Off with their heads', is_internal: false } as any, context);
      await projects.updateTask(taskId, { task_name: `Painted by ${label}` }, context);
    });
    expect(originOf('TICKET_COMMENT_ADDED')).toEqual(origin);
    expect(originOf('PROJECT_TASK_UPDATED')).toEqual(origin);
  });

  describe('an inbound webhook', () => {
    const webhookId = uuidv4();
    const receive = (action: string, body: Record<string, string>) => dispatchInboundWebhookHandler({
      webhook: {
        tenant: world.tenant, inbound_webhook_id: webhookId, slug: SLUG, handler_type: 'direct_action',
        handler_config: { action, field_mapping: Object.fromEntries(Object.keys(body).map((key) => [key, key])) },
      } as any,
      deliveryId: uuidv4(), idempotencyKey: null, body, headers: {},
    });
    const origin = { kind: 'inbound_webhook', id: webhookId };

    beforeAll(async () => {
      await writeEntityMapping(world.tenant, SLUG, 'ticket', ticketId, 'EXT-T', { knex: db });
    });

    const moveTicket = async () => {
      await db('tickets').where({ tenant: world.tenant, ticket_id: ticketId }).update({ status_id: openStatusId });
      await receive('changeTicketStatusByExternalId', { external_id: 'EXT-T', status_id: waitingStatusId });
      return buildTicketWebhookPayload(consumed('TICKET_STATUS_CHANGED'), db);
    };

    it.each([
      ['full', null, null],
      ['allow-listed', ['task_name'], ['status_name']],
    ])('comes back in the %s delivery of its own change', async (_mode, taskFields, ticketFields) => {
      await receive('createProjectTask', { project_id: world.projectId, task_name: 'Mirror', external_id: uuidv4() });
      const task = await buildProjectTaskWebhookPayload(consumed('PROJECT_TASK_CREATED'), db);
      expect(applyPayloadAllowlist('project', task as any, taskFields, ['task_id'])).toMatchObject({ task_name: 'Mirror', origin });
      expect(applyPayloadAllowlist('ticket', await moveTicket() as any, ticketFields)).toMatchObject({ status_name: 'Waiting', origin });
    });

    it('comes back in ids-only deliveries', async () => {
      await receive('createProjectTask', { project_id: world.projectId, task_name: 'Mirror', external_id: uuidv4() });
      const task = await buildProjectTaskWebhookPayload(consumed('PROJECT_TASK_CREATED'), db);
      expect(buildIdsOnlyPayload('project.task.created', task as any)).toEqual({ task_id: task!.task_id, origin });

      expect(buildIdsOnlyPayload('ticket.status_changed', await moveTicket() as any)).toMatchObject({ ticket_id: ticketId, origin });
    });
  });

  it('keeps the workflow on a comment whose event a job has to send again', async () => {
    const origin = { kind: 'workflow', id: uuidv4() } as const;
    // The model stores the event with the comment; nothing here sends it, as after a crash.
    const comment = await runWithWriteOrigin(origin, () => db.transaction((trx) => TicketModel.createComment(
      { ticket_id: ticketId, content: note, is_internal: false, is_resolution: false, author_type: 'system', author_id: world.alice } as any,
      world.tenant, trx, {} as any,
    )));
    expect(events).toEqual([]);
    await runWithWriteOrigin({ kind: 'system' }, () => publishScheduledCommentHandler({ tenantId: world.tenant, ticketId, commentId: comment.comment_id }));
    expect(originOf('TICKET_COMMENT_ADDED')).toEqual(origin);
  });

  it('names the system for a job of its own', async () => {
    await runWithWriteOrigin({ kind: 'system' }, () => projects.updateTask(taskId, { task_name: 'Painted overnight' }, {
      tenant: world.tenant, userId: world.alice, user: world.user,
    } as any));
    expect(originOf('PROJECT_TASK_UPDATED')).toEqual({ kind: 'system' });
  });

  it('keeps the origin of whoever scheduled a comment when a job publishes it', async () => {
    await createComment({
      ticket_id: ticketId, user_id: world.alice, author_type: 'internal', note, is_internal: false, is_resolution: false,
      publish_state: 'scheduled', scheduled_publish_at: new Date(Date.now() + 3_600_000).toISOString(), scheduled_publish_tz: 'UTC',
    } as any);
    const context = { apiKeyId: 'key-1', tenant: world.tenant, userId: world.alice, user: world.user } as any;
    await runWithApiContext(context, () => tickets.addComment(ticketId, {
      comment_text: 'Later', is_internal: false,
      scheduled_publish_at: new Date(Date.now() + 3_600_000).toISOString(), scheduled_publish_tz: 'UTC',
    } as any, context));
    expect(jobs).toHaveLength(2);
    expect(events.filter((event) => event.eventType === 'TICKET_COMMENT_ADDED')).toEqual([]);

    const seen: unknown[] = [];
    for (const { data } of jobs) {
      await db('comments').where({ tenant: world.tenant, comment_id: data.commentId }).update({ scheduled_publish_at: new Date(Date.now() - 1000) });
      events.length = 0;
      await runWithWriteOrigin({ kind: 'system' }, () => publishScheduledCommentHandler(data));
      const payload = only('TICKET_COMMENT_ADDED');
      expect(payload).toMatchObject({ ticketId, comment: { author: 'Alice Liddell', isInternal: false } });
      seen.push(payload.origin);
    }
    expect(seen).toEqual([{ kind: 'ui' }, { kind: 'api_key', id: 'key-1' }]);
  });
});
