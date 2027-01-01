import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '@alga-psa/core/logger';
import { TenantEmailService } from '@alga-psa/email';
import { DelayedEmailQueue } from '../../../../../packages/email/src/DelayedEmailQueue';
import { sendTestEmailAction } from '@alga-psa/notifications/actions/notification-actions/notificationActions';

const state = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>>,
  tables: [] as string[],
  enqueue: vi.fn(),
  deliver: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: {} }),
  getConnection: async () => ({}),
  isTenantSuspended: async () => false,
  withTransaction: (_knex: unknown, callback: (trx: object) => unknown) => callback({}),
  tenantDb: (_trx: unknown, tenant: string) => ({
    tenantJoin: vi.fn(),
    table: (table: string) => {
      expect(tenant).toBe('tenant-1');
      state.tables.push(table);
      const query = {
        where: () => query,
        whereNull: () => query,
        select: () => query,
        first: async () => state.rows[table],
      };
      return query;
    },
  }),
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('../../../../../packages/email/src/inlineBrandLogo', () => ({
  embedBrandLogo: async (html: string) => ({ html, attachments: [] }),
}));
vi.mock('@alga-psa/notifications/notifications/email', () => ({ getEmailNotificationService: vi.fn() }));

const service = TenantEmailService.getInstance('tenant-1');
const templateName = 'SURVEY_PROJECT_CLOSED';
const recipient = 'editor@example.invalid';
const fields = [
  ['subject', 'subject'],
  ['html_content', 'html'],
  ['text_content', 'text'],
] as const;

describe('sendTestEmailAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.tables = [];
    const stored = {
      name: templateName,
      subject: 'Saved {{project_name}}',
      html_content: '<p>Saved</p>',
      text_content: 'Saved',
    };
    state.rows = {
      users: { email: recipient },
      system_email_templates: { ...stored },
      tenant_email_templates: { ...stored },
    };
    vi.spyOn(TenantEmailService, 'validateEmailSettings').mockResolvedValue({ valid: true });
    vi.spyOn(DelayedEmailQueue, 'getInstance').mockReturnValue({
      isReady: () => true,
      enqueue: state.enqueue,
    } as unknown as DelayedEmailQueue);
    vi.spyOn(service as any, 'checkRateLimits').mockResolvedValue({ allowed: true });
    vi.spyOn(service as any, 'refreshProviderState').mockResolvedValue({
      emailProvider: { providerId: 'fixture-smtp', providerType: 'smtp', sendEmail: state.deliver },
      fromAddress: { email: 'sender@example.invalid' },
    });
    vi.spyOn(service as any, 'logEmailSendResult').mockResolvedValue(undefined);
    state.deliver.mockResolvedValue({ success: true, providerId: 'fixture-smtp', providerType: 'smtp' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each(['draft', 'stored'] as const)('malformed %s', (source) => {
    it.each(fields)('rejects %s before rate limiting or delivery', async (key, field) => {
      const rateLimit = vi.mocked((service as any).checkRateLimits);
      rateLimit.mockResolvedValue({ allowed: false, reason: 'tenant limit' });
      const secretContent = ['credential-sentinel', 'https://secret.example.invalid/token'];
      const malformed = `{{#if rating_compact}} {{project_name}} ${secretContent.join(' ')}`;
      if (source === 'stored') state.rows.tenant_email_templates[key] = malformed;

      const result = await (source === 'draft'
        ? sendTestEmailAction(1, 'system', { [key]: malformed })
        : sendTestEmailAction(2, 'tenant'));

      expect.soft(state.enqueue).toHaveBeenCalledTimes(0);
      expect.soft(state.deliver).toHaveBeenCalledTimes(0);
      expect.soft(result).toEqual({ success: false, error: `Cannot render ${templateName} ${field}` });
      expect(rateLimit).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        'Email template rendering failed',
        expect.objectContaining({ templateName, field }),
      );
      const diagnostics = JSON.stringify({
        result,
        logs: [logger.debug, logger.info, logger.warn, logger.error].map((log) => vi.mocked(log).mock.calls),
      });
      for (const sentinel of [...secretContent, 'Office 365 migration']) {
        expect(diagnostics).not.toContain(sentinel);
      }
    });
  });

  it('renders draft overrides with a false flag and all five survey rows', async () => {
    const rows = '{{#each rating_options}}{{this.rating}}={{this.label}};{{/each}}';
    const conditional = '{{#if rating_compact}}compact{{else}}standard{{/if}}';
    await expect(sendTestEmailAction(1, 'system', {
      subject: 'Draft {{missing}}' + conditional,
      html_content: '<p>' + conditional + ' ' + rows + '</p>',
      text_content: conditional + ' ' + rows,
    })).resolves.toEqual({ success: true, sentTo: recipient });
    expect(state.tables.slice(0, 2)).toEqual(['users', 'system_email_templates']);
    const ratings = '1=Very Poor;2=Poor;3=Average;4=Good;5=Excellent;';
    expect(state.deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      subject: '[TEST] Draft standard',
      html: '<p>standard ' + ratings + '</p>',
      text: 'standard ' + ratings,
    }), 'tenant-1');
    expect(state.enqueue).toHaveBeenCalledTimes(0);
  });

  it('uses stored tenant content when no draft is supplied', async () => {
    await expect(sendTestEmailAction(2, 'tenant')).resolves.toEqual({ success: true, sentTo: recipient });
    expect(state.tables.slice(0, 2)).toEqual(['users', 'tenant_email_templates']);
    expect(state.deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      subject: '[TEST] Saved Office 365 migration',
      html: '<p>Saved</p>',
      text: 'Saved',
    }), 'tenant-1');
    expect(state.enqueue).toHaveBeenCalledTimes(0);
  });

  it('delivers literal Handlebars-like text in each field after one evaluation', async () => {
    const literal = '{{project_name}}';
    // Handlebars emits the escaped expression literally on its first pass.
    const escaped = '\\' + literal;
    await expect(sendTestEmailAction(2, 'tenant', {
      subject: escaped, html_content: '<p>' + escaped + '</p>', text_content: escaped,
    })).resolves.toEqual({ success: true, sentTo: recipient });
    expect(state.deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      subject: '[TEST] ' + literal, html: '<p>' + literal + '</p>', text: literal,
    }), 'tenant-1');
    expect(state.enqueue).toHaveBeenCalledTimes(0);
  });

  it('reports rate limiting for a valid test send without queueing', async () => {
    const rateLimit = vi.mocked((service as any).checkRateLimits);
    rateLimit.mockResolvedValue({ allowed: false, reason: 'tenant limit' });
    const result = await sendTestEmailAction(2, 'tenant');

    expect.soft(state.enqueue).toHaveBeenCalledTimes(0);
    expect.soft(state.deliver).toHaveBeenCalledTimes(0);
    expect(result).toEqual({ success: false, error: 'Email rate limited' });
    expect(rateLimit).toHaveBeenCalledTimes(1);
  });

  it('preserves a plain-text field that renders empty', async () => {
    await expect(sendTestEmailAction(2, 'tenant', {
      text_content: '{{#if rating_compact}}Compact{{/if}}',
    })).resolves.toEqual({ success: true, sentTo: recipient });
    expect(state.deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      html: '<p>Saved</p>', text: '',
    }), 'tenant-1');
    expect(state.enqueue).toHaveBeenCalledTimes(0);
  });

  it('does not confirm delivery if the service returns a queued result', async () => {
    vi.spyOn(service, 'sendEmail').mockResolvedValue({ success: true, queued: true });

    await expect(sendTestEmailAction(2, 'tenant')).resolves.toEqual({
      success: false,
      error: 'Test email was queued. Delivery has not been confirmed.',
    });
    expect(state.deliver).toHaveBeenCalledTimes(0);
  });

  it('returns the existing provider failure', async () => {
    state.deliver.mockResolvedValue({ success: false, providerType: 'smtp', error: 'Delivery rejected' });

    await expect(sendTestEmailAction(2, 'tenant')).resolves.toEqual({ success: false, error: 'Delivery rejected' });
    expect(state.deliver).toHaveBeenCalledTimes(1);
    expect(state.enqueue).toHaveBeenCalledTimes(0);
  });
});
