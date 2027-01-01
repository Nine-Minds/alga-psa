import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { getSecret } from '../../lib/utils/getSecret';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { __testHooks } from '../../lib/eventBus/subscribers/surveySubscriber';
import type { Event } from '@alga-psa/event-schemas';
import { TenantEmailService } from '@alga-psa/email';
import type { SendSurveyInvitationResult } from '../../services/surveyService';

type TestState = {
  integrationDb: Knex | null;
  currentTenantId: string | null;
  sendMock: vi.Mock<[], Promise<SendSurveyInvitationResult>>;
};

vi.hoisted(() => {
  const key = '__surveyTriggerDispatchTestState__';
  if (!(key in globalThis)) {
    const sendMock = vi.fn<[], Promise<SendSurveyInvitationResult>>();
    (globalThis as any)[key] = {
      integrationDb: null,
      currentTenantId: null,
      sendMock,
    } satisfies TestState;
  }
  return {}
});

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: vi.fn(async () => {
    const state = (globalThis as any)['__surveyTriggerDispatchTestState__'] as TestState;
    if (!state.integrationDb) {
      throw new Error('Test database connection is not initialised');
    }
    return state.integrationDb;
  }),
  destroyAdminConnection: vi.fn(async () => undefined),
}));

vi.mock('../../lib/db', () => ({
  createTenantKnex: vi.fn(async () => {
    const state = (globalThis as any)['__surveyTriggerDispatchTestState__'] as TestState;
    if (!state.integrationDb) {
      throw new Error('Test database connection is not initialised');
    }
    return {
      knex: state.integrationDb,
      tenant: state.currentTenantId,
    };
  }),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
}));

// getSurveyTriggersForTenant lives in @alga-psa/surveys and resolves its
// connection through @alga-psa/db's createTenantKnex, not server/src/lib/db.
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => {
      const state = (globalThis as any)['__surveyTriggerDispatchTestState__'] as TestState;
      if (!state.integrationDb) {
        throw new Error('Test database connection is not initialised');
      }
      return {
        knex: state.integrationDb,
        tenant: state.currentTenantId,
      };
    }),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock('../../lib/eventBus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('../../services/surveyService', () => ({
  sendSurveyInvitation: (globalThis as any)['__surveyTriggerDispatchTestState__'].sendMock,
}));

describe('Survey trigger dispatch integration', () => {
  let db: Knex;
  const databaseName = `survey_dispatch_test_${uuidv4().replaceAll('-', '')}`;
  let initialization: Promise<Knex> | undefined;
  const previousDatabaseName = process.env.DB_NAME_SERVER;
  let tenantId: string;
  let clientId: string;
  let contactId: string;
  let ticketId: string;
  let projectId: string;
  let templateId: string;
  let statusId: string;

  const getState = () => (globalThis as any)['__surveyTriggerDispatchTestState__'] as TestState;

  function tenantTable(table: string) {
    return tenantDb(db, tenantId).table(table);
  }

  function tenantRows() {
    return tenantDb(db, tenantId).unscoped('tenants', 'survey trigger dispatch test fixture creates and removes tenant rows');
  }

  beforeAll(async () => {
    // Initial-schema grants use this environment value, even with an explicit databaseName.
    process.env.DB_NAME_SERVER = databaseName;
    // Each case seeds its full tenant graph; development tenants are unrelated.
    initialization = createTestDbConnection({ databaseName, runSeeds: false });
    db = await initialization;
    getState().integrationDb = db;
  }, 60000); // 60 second timeout for migrations

  afterAll(async () => {
    try {
      // Vitest timing out a hook does not cancel its initialization promise.
      // Wait for that owned bootstrap before dropping its database.
      try {
        const initialized = await initialization;
        if (initialized) await initialized.destroy();
      } finally {
        getState().integrationDb = null;
        const admin = knex({ client: 'pg', connection: {
          host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
          user: process.env.DB_USER_ADMIN || 'postgres',
          password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
        }, pool: { min: 0, max: 1 } });
        try { await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]); }
        finally { await admin.destroy(); }
      }
    } finally {
      if (previousDatabaseName === undefined) delete process.env.DB_NAME_SERVER;
      else process.env.DB_NAME_SERVER = previousDatabaseName;
    }
  });

  beforeEach(() => {
    const state = getState();
    state.sendMock.mockReset();
    state.sendMock.mockResolvedValue({
      invitationId: uuidv4(),
      surveyUrl: 'https://example.com/survey',
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      contactEmail: 'contact@example.com',
    });
  });

  afterEach(async () => {
    const state = getState();
    if (!state.currentTenantId) {
      return;
    }

    await tenantTable('survey_invitations').delete();
    await tenantTable('tenant_email_templates').delete();
    await tenantTable('survey_triggers').delete().catch(() => undefined);
    await tenantTable('survey_templates').delete().catch(() => undefined);
    await tenantTable('tickets').delete().catch(() => undefined);
    await tenantTable('projects').delete().catch(() => undefined);
    await tenantTable('contacts').delete().catch(() => undefined);
    await tenantTable('clients').delete().catch(() => undefined);
    await tenantTable('statuses').delete().catch(() => undefined);
    await tenantRows().where({ tenant: tenantId }).delete().catch(() => undefined);

    state.currentTenantId = null;
  });

  it('sends a survey invitation when a closed ticket matches trigger conditions', async () => {
    await seedTenantGraph();

    await insertSurveyTrigger({
      statusIds: [statusId],
    });

    await emitTicketClosedEvent();

    const state = getState();
    expect(state.sendMock).toHaveBeenCalledTimes(1);
    expect(state.sendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        ticketId,
        templateId,
        clientId,
        contactId,
      })
    );
  });

  it('does not send surveys when ticket status does not satisfy trigger', async () => {
    await seedTenantGraph();

    await insertSurveyTrigger({
      statusIds: [uuidv4()],
    });

    await emitTicketClosedEvent();

    expect(getState().sendMock).not.toHaveBeenCalled();
  });

  // The real invitation/template/token/response journey is covered by
  // packages/surveys/src/actions/surveyResponseActions.db.test.ts.
  it('sends surveys when a project completes and matches trigger conditions', async () => {
    await seedTenantGraphWithProject();

    await insertSurveyTrigger({
      triggerType: 'project_completed',
    });

    await emitProjectClosedEvent();

    const state = getState();
    expect(state.sendMock).toHaveBeenCalledTimes(1);
    expect(state.sendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        projectId: expect.any(String),
        templateId,
        clientId,
        contactId,
      })
    );
  });

  it.each(['ticket', 'project'] as const)('renders the closed %s invitation through the real sender', async (subject) => {
    const isProject = subject === 'project';
    if (isProject) await seedTenantGraphWithProject();
    else await seedTenantGraph();

    const closedAt = new Date('2026-12-22T12:00:00Z');
    if (isProject) {
      await tenantTable('projects').where({ project_id: projectId }).update({
        completion_timestamps: [new Date('2026-12-01T12:00:00Z'), closedAt],
      });
    } else {
      await tenantTable('tickets').where({ ticket_id: ticketId }).update({ closed_at: closedAt });
    }
    const templateName = isProject ? 'SURVEY_PROJECT_CLOSED' : 'SURVEY_TICKET_CLOSED';
    const title = isProject ? '{{project_name}}' : '{{ticket_subject}}';
    const closeDate = isProject ? '{{project_closed_at}}' : '{{ticket_closed_at}}';
    const body = `${closeDate} {{expires_at}} {{#each rating_options}}{{this.rating}};{{/each}}`;
    await tenantTable('tenant_email_templates').insert({
      tenant: tenantId,
      name: templateName,
      language_code: 'en',
      subject: title,
      html_content: `<p>${body}</p>`,
      text_content: body,
    });

    const rendered = vi.fn();
    const spy = vi.spyOn(TenantEmailService.prototype, 'sendEmail').mockImplementation(async (params) => {
      expect(params.mailClass).toBe('survey');
      expect(params.templateData?.rating_options).toHaveLength(5);
      expect(typeof params.templateData?.expires_at).toBe('string');
      rendered(await params.templateProcessor!.process(params));
      return { success: true };
    });

    try {
      const { sendSurveyInvitation } = await vi.importActual<typeof import('../../services/surveyService')>('../../services/surveyService');
      const result = await sendSurveyInvitation({
        tenantId, templateId, locale: 'fr',
        ...(isProject ? { projectId } : { ticketId }),
      });
      expect(result.contactEmail).toBe('contact@example.com');
      const text = `December 22, 2026 ${result.expiresAt.toISOString()} 1;2;3;4;5;`;
      expect(rendered).toHaveBeenCalledExactlyOnceWith({
        subject: isProject ? 'Integration Project' : 'Integration Ticket',
        html: `<p>${text}</p>`,
        text,
      });
    } finally {
      spy.mockRestore();
    }
  });

  async function seedTenantGraph() {
    tenantId = uuidv4();
    clientId = uuidv4();
    contactId = uuidv4();
    ticketId = uuidv4();
    templateId = uuidv4();
    statusId = uuidv4();
    getState().currentTenantId = tenantId;

    const now = new Date();

    await tenantRows().insert({
      tenant: tenantId,
      email: 'integration-tenant@example.com',
      plan: 'standard',
      client_name: 'Integration Tenant',
      created_at: now,
      updated_at: now,
    });

    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: clientId,
      client_name: 'Integration Client',
      created_at: now,
      updated_at: now,
    });

    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Integration Contact',
      email: 'contact@example.com',
      client_id: clientId,
      created_at: now,
      updated_at: now,
    });

    await tenantTable('statuses').insert({
      tenant: tenantId,
      status_id: statusId,
      name: 'Closed',
      status_type: 'ticket',
      order_number: 1,
      is_closed: true,
      created_at: now,
    });

    await tenantTable('survey_templates').insert({
      tenant: tenantId,
      template_id: templateId,
      template_name: 'Integration Template',
      is_default: true,
      rating_type: 'stars',
      rating_scale: 5,
      rating_labels: { '1': 'Poor', '5': 'Great' },
      prompt_text: 'How was the ticket?',
      comment_prompt: 'Tell us more',
      thank_you_text: 'Thanks!',
      enabled: true,
      created_at: now,
      updated_at: now,
    });

    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `TCK-${uuidv4().slice(0, 8)}`,
      title: 'Integration Ticket',
      client_id: clientId,
      contact_name_id: contactId,
      status_id: statusId,
      is_closed: true,
      entered_at: now,
      updated_at: now,
      closed_at: now,
    });
  }

  async function insertSurveyTrigger(options: { statusIds?: string[]; triggerType?: string }) {
    await tenantTable('survey_triggers').insert({
      tenant: tenantId,
      trigger_id: uuidv4(),
      template_id: templateId,
      trigger_type: options.triggerType || 'ticket_closed',
      trigger_conditions: {
        status_id: options.statusIds,
      },
      enabled: true,
      created_at: new Date(),
      updated_at: new Date(),
    });
  }

  async function emitTicketClosedEvent() {
    const event: Event = {
      id: uuidv4(),
      eventType: 'TICKET_CLOSED',
      timestamp: new Date().toISOString(),
      payload: {
        tenantId,
        ticketId,
        userId: uuidv4(),
      },
    };

    await __testHooks.handleTicketClosedEvent(event);
  }

  async function seedTenantGraphWithProject() {
    tenantId = uuidv4();
    clientId = uuidv4();
    contactId = uuidv4();
    projectId = uuidv4();
    templateId = uuidv4();
    getState().currentTenantId = tenantId;

    const now = new Date();

    await tenantRows().insert({
      tenant: tenantId,
      email: 'integration-tenant@example.com',
      plan: 'standard',
      client_name: 'Integration Tenant',
      created_at: now,
      updated_at: now,
    });

    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: clientId,
      client_name: 'Integration Client',
      created_at: now,
      updated_at: now,
    });

    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Integration Contact',
      email: 'contact@example.com',
      client_id: clientId,
      created_at: now,
      updated_at: now,
    });

    await tenantTable('survey_templates').insert({
      tenant: tenantId,
      template_id: templateId,
      template_name: 'Integration Template',
      is_default: true,
      rating_type: 'stars',
      rating_scale: 5,
      rating_labels: { '1': 'Poor', '5': 'Great' },
      prompt_text: 'How was the project?',
      comment_prompt: 'Tell us more',
      thank_you_text: 'Thanks!',
      enabled: true,
      created_at: now,
      updated_at: now,
    });

    // Create a status for the project
    const projectStatusId = uuidv4();
    await tenantTable('statuses').insert({
      tenant: tenantId,
      status_id: projectStatusId,
      name: 'Completed',
      status_type: 'project',
      order_number: 999,
      is_closed: true,
      created_at: now,
    });

    await tenantTable('projects').insert({
      tenant: tenantId,
      project_id: projectId,
      project_number: `PRJ-${uuidv4().slice(0, 8)}`,
      wbs_code: `PRJ-${uuidv4().slice(0, 8)}`,
      project_name: 'Integration Project',
      client_id: clientId,
      contact_name_id: contactId,
      status: projectStatusId,
      created_at: now,
      updated_at: now,
    });
  }

  async function emitProjectClosedEvent() {
    const event: Event = {
      id: uuidv4(),
      eventType: 'PROJECT_CLOSED',
      timestamp: new Date().toISOString(),
      payload: {
        tenantId,
        projectId,
        userId: uuidv4(),
        changes: {
          status: {
            is_closed: true,
          },
        },
      },
    };

    await __testHooks.handleProjectClosedEvent(event);
  }
});
