import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>>,
  tables: [] as string[],
  send: vi.fn(),
  inbox: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: (_knex: unknown, callback: (trx: object) => unknown) => callback({}),
  tenantDb: (_trx: unknown, tenant: string) => ({
    table: (table: string) => {
      expect(tenant).toBe('tenant-1');
      state.tables.push(table);
      const query = { where: () => query, select: () => query, first: async () => state.rows[table] };
      return query;
    },
  }),
}));
vi.mock('@alga-psa/email', async () => ({
  StaticTemplateProcessor: (await import('../../../../../packages/email/src/templateProcessors')).StaticTemplateProcessor,
  TenantEmailService: {
    validateEmailSettings: async () => ({ valid: true }),
    getInstance: () => ({ sendEmail: state.send }),
  },
}));
vi.mock('@alga-psa/notifications/notifications/email', () => ({ getEmailNotificationService: vi.fn() }));

import { sendTestEmailAction } from '@alga-psa/notifications/actions/notification-actions/notificationActions';
import type { ITemplateProcessor, TemplateProcessorOptions } from '../../../../../packages/email/src/templateProcessors';

describe('sendTestEmailAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.tables = [];
    const stored = {
      name: 'SURVEY_PROJECT_CLOSED',
      subject: 'Saved {{project_name}}',
      html_content: '<p>Saved</p>',
      text_content: 'Saved',
    };
    state.rows = { users: { email: 'editor@example.invalid' }, system_email_templates: stored, tenant_email_templates: stored };
    state.send.mockImplementation(async (params: TemplateProcessorOptions & { templateProcessor: ITemplateProcessor }) => {
      try {
        state.inbox(await params.templateProcessor.process(params));
        return { success: true };
      } catch (error) {
        return { success: false, error: (error as Error).message };
      }
    });
  });

  it('renders an unsaved draft with a false flag and all five survey rows', async () => {
    const rows = '{{#each rating_options}}{{this.rating}}={{this.label}};{{/each}}';
    const conditional = '{{#if rating_compact}}compact{{else}}standard{{/if}}';
    await expect(sendTestEmailAction(1, 'system', {
      subject: 'Draft {{missing}}' + conditional,
      html_content: '<p>' + conditional + ' ' + rows + '</p>',
      text_content: conditional + ' ' + rows,
    })).resolves.toEqual({ success: true, sentTo: 'editor@example.invalid' });
    expect(state.tables).toEqual(['users', 'system_email_templates']);
    const ratings = '1=Very Poor;2=Poor;3=Average;4=Good;5=Excellent;';
    expect(state.inbox).toHaveBeenCalledExactlyOnceWith({
      subject: '[TEST] Draft standard',
      html: '<p>standard ' + ratings + '</p>',
      text: 'standard ' + ratings,
    });
  });

  it('uses stored tenant content when no draft is supplied', async () => {
    await expect(sendTestEmailAction(2, 'tenant')).resolves.toMatchObject({ success: true });
    expect(state.tables).toEqual(['users', 'tenant_email_templates']);
    expect(state.inbox).toHaveBeenCalledWith(expect.objectContaining({ subject: expect.stringMatching(/^\[TEST\] Saved \S/) }));
  });

  it('returns a readable failure on malformed draft content without delivery', async () => {
    await expect(sendTestEmailAction(1, 'system', { text_content: '{{#if rating_compact}}' }))
      .resolves.toEqual({ success: false, error: 'Cannot render SURVEY_PROJECT_CLOSED text' });
    expect(state.inbox).not.toHaveBeenCalled();
  });
});
