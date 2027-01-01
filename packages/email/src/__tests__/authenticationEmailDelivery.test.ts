import { inspect } from 'node:util';
import Handlebars from 'handlebars';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  first: vi.fn(),
  systemSend: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/core/logger', () => ({ default: mocks.logger }));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, callback: () => unknown) => callback(),
  getConnection: async () => ({}),
  createTenantKnex: async () => ({ knex: {} }),
  isTenantSuspended: async () => false,
  tenantDb: () => ({
    tenantJoin: vi.fn(),
    table: (table: string) => {
      const query = {
        select: () => query,
        where: () => query,
        whereNull: () => query,
        first: (criteria?: unknown) => mocks.first(table, criteria),
        insert: async () => 1,
      };
      return query;
    },
  }),
}));
vi.mock('../emailLocaleResolver', () => ({
  getUserInfoForEmail: async () => null,
  resolveEmailLocale: async () => 'en',
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: async () => undefined,
}));
vi.mock('../index', async () => ({
  TenantEmailService: (await import('../TenantEmailService')).TenantEmailService,
  getSystemEmailService: async () => ({ sendEmail: mocks.systemSend }),
}));

import { DelayedEmailQueue, type RedisClientLike } from '../DelayedEmailQueue';
import { renderEmailTemplate } from '../renderEmailTemplate';
import { sendPasswordResetEmail } from '../sendPasswordResetEmail';
import { sendVerificationEmail } from '../sendVerificationEmail';
import { TenantEmailService } from '../TenantEmailService';

const tenant = 'email-auth-fixture';
const email = 'recipient@example.invalid';
const sensitive = 'synthetic-auth-sensitive-value';
const literal = 'Example & Co {{literal}}';
const resetLink = `https://example.invalid/reset?token=${sensitive}`;
const reset = () => sendPasswordResetEmail({
  tenant, email, resetLink, clientName: literal, userName: 'Test User',
  expirationTime: '1 hour', supportEmail: 'support@example.invalid',
});
const verify = () => sendVerificationEmail({
  tenant, email, token: sensitive, registrationId: 'fixture',
});

const databaseFields = [
  ['subject', 'subject'],
  ['html', 'html_content'],
  ['text', 'text_content'],
] as const;

const senders = [
  { name: 'password-reset', send: reset, value: 'clientName', secret: 'resetLink' },
  { name: 'email-verification', send: verify, value: 'registrationClientName', secret: 'verificationUrl' },
];

function mockTemplate(row: Record<string, string>) {
  mocks.first.mockImplementation((table: string) => ({
    clients: { client_name: literal },
    tenants: { client_name: 'Test MSP' },
    system_email_templates: { ...row, language_code: 'en' },
  })[table]);
}

const providerSend = vi.fn(async (_message: unknown) => ({
  success: true, providerId: 'tenant-smtp', providerType: 'smtp', sentAt: new Date(),
}));

describe('authentication template delivery', () => {
  const service = TenantEmailService.getInstance(tenant);
  let queue: DelayedEmailQueue;

  beforeEach(() => {
    vi.clearAllMocks();
    queue = DelayedEmailQueue.getInstance({ checkIntervalMs: 3_600_000 });
    vi.spyOn(service as any, 'refreshProviderState').mockResolvedValue({
      emailProvider: { providerId: 'tenant-smtp', providerType: 'smtp', sendEmail: providerSend },
      providerInitError: null,
      fromAddress: { email: 'notifications@example.invalid' },
      settings: null,
    });
  });

  afterEach(() => {
    DelayedEmailQueue.resetInstance();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  describe.each(senders)('$name', ({ name, send, value, secret }) => {
    it.each(databaseFields)('rejects malformed %s with a denied rate check and ready queue', async (field, column) => {
      mockTemplate({
        subject: 'Subject', html_content: '<p>Body</p>', text_content: 'Body',
        [column]: `{{#if ${secret}}}`,
      });
      vi.spyOn(service as any, 'checkRateLimits').mockResolvedValue({ allowed: false, reason: 'quota' });
      vi.spyOn(queue, 'isReady').mockReturnValue(true);
      const enqueue = vi.spyOn(queue, 'enqueue').mockResolvedValue(undefined);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const result = await send().catch((error: Error) => error);
      const diagnostic = `Cannot render ${name} ${field}`;

      if (name === 'password-reset') {
        expect(result).toBeInstanceOf(Error);
        expect((result as Error).message).toBe(diagnostic);
      } else {
        expect(result).toBe(false);
      }
      expect(mocks.logger.warn).toHaveBeenCalledWith('Email template rendering failed',
        expect.objectContaining({ templateName: name, field }));
      expect(enqueue).not.toHaveBeenCalled();
      expect(providerSend).not.toHaveBeenCalled();
      expect(mocks.systemSend).not.toHaveBeenCalled();
      const diagnostics = inspect(
        [result, consoleError.mock.calls, ...Object.values(mocks.logger).map(log => log.mock.calls)],
        { depth: null },
      );
      expect(diagnostics).not.toContain(sensitive);
      expect(diagnostics).not.toContain(email);
      expect(diagnostics).not.toMatch(/\{\{#if|Parse error/);
    });

    it.each([false, true])('renders once with rate denial = %s', async (rateDenied) => {
      mockTemplate({
        subject: `Name: {{${value}}}`,
        html_content: `<p>{{${value}}}</p>`,
        text_content: `{{${value}}}`,
      });
      const compile = vi.spyOn(Handlebars, 'compile');
      const rate = vi.spyOn(service as any, 'checkRateLimits').mockResolvedValue({ allowed: true });
      if (rateDenied) rate.mockResolvedValueOnce({ allowed: false, reason: 'quota' });
      const stored = new Map<string, string>();
      const redis: RedisClientLike = {
        set: async (key, entry) => stored.set(key, entry),
        get: async (key) => stored.get(key) ?? null,
        del: async (key) => Number(stored.delete(String(key))),
        zAdd: vi.fn(async () => 1),
        zRangeByScore: async () => vi.mocked(redis.zAdd).mock.calls.map(([, item]) => item.value),
        zRem: async () => 1,
        zCard: async () => stored.size,
      };
      await queue.initialize(async () => redis, async (tenantId, params) => {
        await TenantEmailService.getInstance(tenantId).sendEmail(params);
      });

      expect(await send()).toBe(true);
      expect(compile).toHaveBeenCalledTimes(3);
      if (rateDenied) {
        expect(stored.size).toBe(1);
        expect(providerSend).not.toHaveBeenCalled();
        expect(await queue.processReady()).toBe(1);
        expect(stored.size).toBe(0);
      }
      expect(compile).toHaveBeenCalledTimes(3);
      expect(providerSend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        subject: `Name: ${literal}`,
        html: '<p>Example &amp; Co {{literal}}</p>',
        text: literal,
      }), tenant);
      expect(mocks.systemSend).not.toHaveBeenCalled();
    });
  });

  it('suppresses runtime helper output before a failed authentication send', async () => {
    mockTemplate({
      subject: 'Subject',
      html_content: '{{log verificationUrl}}{{missingHelper verificationUrl}}',
      text_content: 'Body',
    });
    vi.spyOn(service as any, 'checkRateLimits').mockResolvedValue({ allowed: true });
    vi.spyOn(queue, 'isReady').mockReturnValue(true);
    const enqueue = vi.spyOn(queue, 'enqueue').mockResolvedValue(undefined);
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await verify()).toBe(false);
    expect(consoleError).toHaveBeenCalledWith('Error sending verification email:',
      expect.objectContaining({ message: 'Cannot render email-verification html' }));
    expect(mocks.logger.warn).toHaveBeenCalledWith('Email template rendering failed',
      expect.objectContaining({ templateName: 'email-verification', field: 'html' }));
    expect(enqueue).not.toHaveBeenCalled();
    expect(providerSend).not.toHaveBeenCalled();
    expect(mocks.systemSend).not.toHaveBeenCalled();
    const logs = [...Object.values(mocks.logger), consoleLog, consoleInfo, consoleWarn, consoleError];
    expect(logs.some(log => inspect(log.mock.calls, { depth: null }).includes(sensitive))).toBe(false);
  });

  it.each([false, true])('suppresses successful log invocations with quiet = %s', (quiet) => {
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(renderEmailTemplate('{{log secret}}{{subject}}', { secret: sensitive, subject: 'Safe' }, { quiet })).toBe('Safe');
    expect(consoleInfo).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });
});
