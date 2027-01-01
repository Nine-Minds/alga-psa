import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sendEmail, first } = vi.hoisted(() => ({ sendEmail: vi.fn(), first: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  runWithTenant: (_tenant: string, callback: () => unknown) => callback(),
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({
    table: (table: string) => {
      const query = { select: () => query, where: () => query, first: () => first(table) };
      return query;
    },
  }),
}));
vi.mock('../emailLocaleResolver', () => ({
  getUserInfoForEmail: async () => null,
  resolveEmailLocale: async () => 'en',
}));
vi.mock('../TenantEmailService', () => ({ TenantEmailService: { sendEmail } }));

import { sendVerificationEmail } from '../sendVerificationEmail';

describe('sendVerificationEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    first.mockImplementation((table: string) => ({
      clients: { client_name: 'Example & Co' },
      tenants: { client_name: 'Test MSP' },
      system_email_templates: {
        language_code: 'en',
        subject: 'Verify your email{{#if registrationClientName}} for {{registrationClientName}}{{/if}}',
        html_content: '<p>{{registrationClientName}}</p>',
        text_content: '{{registrationClientName}}',
      },
    })[table]);
  });

  const params = { tenant: 'test-tenant', email: 'recipient@example.invalid', token: 'fixture', registrationId: 'fixture' };

  it('supplies the client name to the real database renderer', async () => {
    sendEmail.mockImplementation(async ({ templateProcessor, ...options }) => {
      expect(options.locale).toBe('en');
      expect(await templateProcessor.process(options)).toEqual({
        subject: 'Verify your email for Example & Co',
        html: '<p>Example &amp; Co</p>',
        text: 'Example & Co',
      });
      return { success: true };
    });
    await expect(sendVerificationEmail(params)).resolves.toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('returns false on delivery failure', async () => {
    sendEmail.mockResolvedValue({ success: false, error: 'Cannot render email-verification subject' });
    await expect(sendVerificationEmail(params)).resolves.toBe(false);
    expect(sendEmail).toHaveBeenCalledOnce();
  });
});
