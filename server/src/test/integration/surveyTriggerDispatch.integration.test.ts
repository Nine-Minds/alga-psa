import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import Handlebars from 'handlebars';
import { inspect } from 'node:util';
import logger from '@alga-psa/core/logger';
import { getSecret } from '../../lib/utils/getSecret';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { __testHooks } from '../../lib/eventBus/subscribers/surveySubscriber';
import type { Event } from '@alga-psa/event-schemas';
import {
  DelayedEmailQueue, StaticTemplateProcessor, SystemEmailService, TenantEmailService,
  sendPortalInvitationEmail, sendTeamInvitationEmail, type RedisClientLike,
} from '@alga-psa/email';
import { publishWorkflowEvent } from '../../lib/eventBus/publishers';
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
    getConnection: vi.fn(async () => {
      const state = (globalThis as any)['__surveyTriggerDispatchTestState__'] as TestState;
      if (!state.integrationDb) {
        throw new Error('Test database connection is not initialised');
      }
      return state.integrationDb;
    }),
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

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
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
  }, 120_000);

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

  describe('outbound template queue', () => {
    const fields = [
      ['subject', 'subject'],
      ['html', 'html_content'],
      ['text', 'text_content'],
    ] as const;
    const secretMarker = 'synthetic-private-template-marker';
    const literal = 'Fixture & Co {{literal}}';

    function invite(name: 'portal-invitation' | 'team-invitation') {
      const common = { tenant: tenantId, email: 'contact@example.com', validityDays: 7 };
      const link = `https://example.invalid/invite/${secretMarker}`;
      return name === 'portal-invitation'
        ? sendPortalInvitationEmail({ ...common, clientId, contactName: literal, clientName: literal, portalLink: link })
        : sendTeamInvitationEmail({
          ...common, teamMemberName: literal, tenantName: literal,
          roleName: 'Fixture role', invitedByName: 'Fixture inviter', inviteLink: link,
        });
    }

    async function readyQueue(allowed = false) {
      const service = TenantEmailService.getInstance(tenantId);
      const rate = vi.spyOn(service as any, 'checkRateLimits').mockResolvedValue({ allowed, reason: 'quota' });
      const provider = vi.fn(async (_message: unknown) => ({
        success: true, providerId: 'fixture-smtp', providerType: 'smtp', sentAt: new Date(),
      }));
      vi.spyOn(service as any, 'refreshProviderState').mockResolvedValue({
        emailProvider: { providerId: 'fixture-smtp', providerType: 'smtp', sendEmail: provider },
        providerInitError: null,
        fromAddress: { email: 'notifications@example.invalid' },
        settings: null,
      });
      const systemProvider = vi.fn(async (_message: unknown) => ({
        success: true, providerId: 'system-fixture-smtp', providerType: 'smtp', sentAt: new Date(),
      }));
      vi.spyOn(SystemEmailService.prototype as any, 'refreshProviderState').mockResolvedValue({
        emailProvider: { providerId: 'system-fixture-smtp', providerType: 'smtp', sendEmail: systemProvider },
        fromAddress: { email: 'system@example.invalid' },
      });

      const stored = new Map<string, string>();
      const scheduled = new Map<string, number>();
      const redis: RedisClientLike = {
        set: vi.fn(async (key, value) => stored.set(key, value)),
        get: async (key) => stored.get(key) ?? null,
        del: async (key) => Number(stored.delete(String(key))),
        zAdd: async (_key, { value, score }) => { scheduled.set(value, score); return 1; },
        zRangeByScore: async (_key, min, max) => [...scheduled]
          .filter(([, score]) => score >= min && score <= max).map(([id]) => id),
        zRem: async (_key, id) => Number(scheduled.delete(id)),
        zCard: async () => scheduled.size,
      };
      const queue = DelayedEmailQueue.getInstance({ baseDelayMs: 0, checkIntervalMs: 3_600_000 });
      await queue.initialize(async () => redis, async (retryTenant, params) => {
        const result = await TenantEmailService.getInstance(retryTenant).sendEmail(params);
        if (!result.success) throw new Error(result.error || 'Delayed delivery failed');
      });
      expect(queue.isReady()).toBe(true);
      return { service, rate, provider, systemProvider, queue, stored, redis };
    }

    afterEach(async () => {
      await DelayedEmailQueue.getInstance().shutdown();
      vi.restoreAllMocks();
      vi.mocked(publishWorkflowEvent).mockClear();
    });

    async function storedTemplate(name: string, row: Record<string, string>, language_code = 'en') {
      await tenantTable('tenant_email_templates').insert({ tenant: tenantId, name, language_code, ...row });
    }

    const invitationFields = {
      subject: '{{tenantName}}',
      html_content: '<p>{{expirationTime}} {{tenantName}}</p>',
      text_content: '{{expirationTime}} {{tenantName}}',
    };

    async function surveyFixture(subject: 'ticket' | 'project') {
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
      const name = isProject ? 'SURVEY_PROJECT_CLOSED' : 'SURVEY_TICKET_CLOSED';
      const title = isProject ? '{{project_name}}' : '{{ticket_subject}}';
      const closeDate = isProject ? '{{project_closed_at}}' : '{{ticket_closed_at}}';
      const body = `${closeDate} {{expires_at}} {{#each rating_options}}{{this.rating}};{{/each}}`;
      const { sendSurveyInvitation } = await vi.importActual<typeof import('../../services/surveyService')>(
        '../../services/surveyService',
      );
      return {
        name,
        row: { subject: title, html_content: `<p>${body}</p>`, text_content: body },
        send: () => sendSurveyInvitation({
          tenantId, templateId, locale: 'fr', ...(isProject ? { projectId } : { ticketId }),
        }),
      };
    }

    function captureDiagnostics() {
      return {
        warn: vi.spyOn(logger, 'warn').mockImplementation(() => logger),
        error: vi.spyOn(logger, 'error').mockImplementation(() => logger),
      };
    }

    function expectSafeWarning({ warn, error }: ReturnType<typeof captureDiagnostics>, name: string, field: string) {
      expect(warn).toHaveBeenCalledWith('Email template rendering failed',
        expect.objectContaining({ templateName: name, field, line: expect.any(Number) }));
      expect(inspect([warn.mock.calls, error.mock.calls], { depth: null })).not.toContain(secretMarker);
    }

    async function expectRoundTrip(
      fixture: Awaited<ReturnType<typeof readyQueue>>,
      renderedTemplate: { subject: string; html: string; text: string },
    ) {
      expect(fixture.stored.size).toBe(1);
      expect(fixture.provider).not.toHaveBeenCalled();
      const [{ params }] = [...fixture.stored.values()].map(value => JSON.parse(value));
      expect(Object.hasOwn(params, 'templateProcessor')).toBe(false);
      expect(Object.hasOwn(params, 'templateData')).toBe(false);
      expect(params.renderedTemplate).toEqual(renderedTemplate);

      fixture.rate.mockResolvedValue({ allowed: true });
      const processed = await Promise.all([fixture.queue.processReady(), fixture.queue.processReady()]);
      expect(processed.sort()).toEqual([0, 1]);
      expect(fixture.stored.size).toBe(0);
      expect(fixture.provider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(renderedTemplate), tenantId);
      expect(fixture.systemProvider).not.toHaveBeenCalled();
    }

    describe.each(['portal-invitation', 'team-invitation'] as const)('%s', (name) => {
      it.each(fields)('rejects malformed %s before spending quota or committing the caller transaction', async (field, column) => {
        await seedTenantGraph();
        await storedTemplate(name, { ...invitationFields, [column]: `{{#if ${secretMarker}}}` });
        const fixture = await readyQueue();
        const diagnostics = captureDiagnostics();
        const action = db.transaction(async (trx) => {
          await tenantDb(trx, tenantId).table('contacts').where({ contact_name_id: contactId })
            .update({ full_name: 'Uncommitted change' });
          await invite(name);
        });
        await expect(action).rejects.toThrow(`Cannot render ${name} ${field}`);
        expectSafeWarning(diagnostics, name, field);
        expect(fixture.rate).not.toHaveBeenCalled();
        expect(fixture.redis.set).not.toHaveBeenCalled();
        expect(fixture.provider).not.toHaveBeenCalled();
        expect(fixture.systemProvider).not.toHaveBeenCalled();
        const contact = await tenantTable('contacts').where({ contact_name_id: contactId }).first();
        expect(contact.full_name).toBe('Integration Contact');
      });

      it.each([['en', '7 days'], ['de', '7 Tagen']])('drains one message in the selected %s language', async (language, validity) => {
        await seedTenantGraph();
        await tenantTable('tenant_settings').insert({ tenant: tenantId, settings: { defaultLocale: 'de' } });
        await storedTemplate(name, invitationFields, language);
        const fixture = await readyQueue();
        const compile = vi.spyOn(Handlebars, 'compile');
        expect(await invite(name)).toBe(true);
        await expectRoundTrip(fixture, {
          subject: literal,
          html: `<p>${validity} Fixture &amp; Co {{literal}}</p>`,
          text: `${validity} ${literal}`,
        });
        expect(compile).toHaveBeenCalledTimes(3);
      });

      it('reuses the rendered message for provider fallback', async () => {
        await seedTenantGraph();
        await storedTemplate(name, invitationFields);
        const fixture = await readyQueue(true);
        fixture.provider.mockImplementationOnce(async () => { throw new Error('Provider rejected the fixture'); });
        const compile = vi.spyOn(Handlebars, 'compile');
        expect(await invite(name)).toBe(true);
        expect(fixture.provider).toHaveBeenCalledTimes(1);
        expect(fixture.systemProvider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          subject: literal, html: '<p>7 days Fixture &amp; Co {{literal}}</p>', text: `7 days ${literal}`,
        }), tenantId);
        expect(compile).toHaveBeenCalledTimes(3);
      });
    });

    describe.each(['ticket', 'project'] as const)('%s survey', (subject) => {
      it.each(fields)('rejects malformed %s before using quota and removes the invitation', async (field, column) => {
        const { name, row, send } = await surveyFixture(subject);
        await storedTemplate(name, { ...row, [column]: `{{#if ${secretMarker}}}` });
        const fixture = await readyQueue();
        const diagnostics = captureDiagnostics();
        const remove = vi.spyOn(db.client, 'query');
        await expect(send()).rejects.toThrow(`Cannot render ${name} ${field}`);
        expectSafeWarning(diagnostics, name, field);
        expect(fixture.rate).not.toHaveBeenCalled();
        expect(fixture.redis.set).not.toHaveBeenCalled();
        expect(fixture.provider).not.toHaveBeenCalled();
        expect(fixture.systemProvider).not.toHaveBeenCalled();
        expect(vi.mocked(publishWorkflowEvent).mock.calls.some(([event]) => event.eventType === 'SURVEY_SENT')).toBe(false);
        expect(remove.mock.calls.some(([, query]) => query.sql.startsWith('delete from "survey_invitations"'))).toBe(true);
        expect(await tenantTable('survey_invitations').select('invitation_id')).toHaveLength(0);
      });

      it('drains one message with the selected-language date, ISO expiry and five ratings', async () => {
        const { name, row, send } = await surveyFixture(subject);
        // The English tenant override wins over the requested French system template.
        await storedTemplate(name, row);
        const fixture = await readyQueue();
        const compile = vi.spyOn(Handlebars, 'compile');
        const result = await send();
        expect(result.contactEmail).toBe('contact@example.com');
        const text = `December 22, 2026 ${result.expiresAt.toISOString()} 1;2;3;4;5;`;
        await expectRoundTrip(fixture, {
          subject: subject === 'project' ? 'Integration Project' : 'Integration Ticket',
          html: `<p>${text}</p>`,
          text,
        });
        expect(compile).toHaveBeenCalledTimes(3);
        expect(vi.mocked(publishWorkflowEvent).mock.calls.filter(([event]) => event.eventType === 'SURVEY_SENT')).toHaveLength(1);
      });
    });

    it('evaluates an unevaluated processor only once across repeated rate denials', async () => {
      await seedTenantGraph();
      const fixture = await readyQueue();
      const process = vi.fn(async () => ({ subject: literal, html: literal, text: literal }));
      expect(await fixture.service.sendEmail({
        mailClass: 'general', tenantId, to: 'contact@example.com',
        templateProcessor: { process }, templateData: { value: literal },
      })).toMatchObject({ success: true, queued: true });
      expect(process).toHaveBeenCalledTimes(1);
      expect(await fixture.queue.processReady()).toBe(1);
      await expectRoundTrip(fixture, { subject: literal, html: literal, text: literal });
      expect(process).toHaveBeenCalledTimes(1);
    });

    it('validates service-side templates before applying the fail-on-denial policy', async () => {
      await seedTenantGraph();
      const fixture = await readyQueue();
      vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      const params = {
        mailClass: 'general' as const, rateLimitBehavior: 'fail' as const,
        tenantId, to: 'contact@example.com', templateData: { item: 'fixture' },
        attachments: [{ filename: 'report.txt', content: Buffer.from('fixture') }],
      };

      const malformed = new StaticTemplateProcessor('Subject', '{{#if item}}', 'Body', 'report-fixture');
      await expect(fixture.service.sendEmail({ ...params, templateProcessor: malformed })).resolves.toMatchObject({
        success: false, error: 'Cannot render report-fixture html',
        metadata: { definitelyNotSent: true, retryable: false, errorCode: 'EMAIL_TEMPLATE_RENDER_FAILED' },
      });
      expect(fixture.rate).not.toHaveBeenCalled();

      const valid = new StaticTemplateProcessor('Subject', '<p>{{item}}</p>', 'Body');
      const process = vi.spyOn(valid, 'process');
      await expect(fixture.service.sendEmail({ ...params, templateProcessor: valid })).resolves.toMatchObject({
        success: false, metadata: { errorCode: 'RATE_LIMITED' },
      });
      expect(process).toHaveBeenCalledTimes(1);
      expect(process.mock.invocationCallOrder[0]).toBeLessThan(fixture.rate.mock.invocationCallOrder[0]);

      await expect(fixture.queue.enqueue(tenantId, { ...params, templateProcessor: valid }))
        .rejects.toThrow('Delayed email requires rendered content');
      expect(fixture.redis.set).not.toHaveBeenCalled();
      expect(fixture.provider).not.toHaveBeenCalled();
    });

    it('preserves static template syntax literally when data is omitted', async () => {
      await seedTenantGraph();
      const fixture = await readyQueue();
      const compile = vi.spyOn(Handlebars, 'compile');
      expect(await fixture.service.sendEmail({
        mailClass: 'general', tenantId, to: 'contact@example.com',
        templateProcessor: new StaticTemplateProcessor(literal, literal, literal),
      })).toMatchObject({ success: true, queued: true });
      await expectRoundTrip(fixture, { subject: literal, html: literal, text: literal });
      expect(compile).not.toHaveBeenCalled();
    });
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
