import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import logger from '@alga-psa/core/logger';
import { EmailProviderError } from '@alga-psa/types';
import { connectionFingerprint, verifyProviderSecretFingerprint } from '@alga-psa/core/providerConnectionIdentity';

const runtime = vi.hoisted(() => ({
  companyName: 'Example MSP',
  initializedSettings: [] as Array<Record<string, any>>,
  sent: [] as Array<{ config: Record<string, any>; message: Record<string, any> }>,
  settingsRow: null as Record<string, any> | null,
  concurrentSettingsRow: null as Record<string, any> | null,
  sender: null as Record<string, any> | null,
  logged: [] as Array<Record<string, any>>,
  senderUpdates: [] as Array<Record<string, any>>,
  boardName: 'General Support' as string | null,
  routeDisplayName: null as string | null,
  enterprise: false,
  initializationErrorCode: null as string | null,
  initializationError: null as Error | null,
  fallbackCreated: 0,
  fallbackSent: 0,
  smtpTransports: 0,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: {
    getInstance: () => ({ isReady: () => false }),
  },
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('../features', () => ({
  get isEnterprise() { return runtime.enterprise; },
}));
vi.mock('../system/SystemEmailProviderFactory', () => ({
  SystemEmailProviderFactory: {
    createProvider: vi.fn(async () => {
      runtime.fallbackCreated += 1;
      return {
        providerId: 'system-provider',
        providerType: 'system',
        capabilities: {},
        sendEmail: vi.fn(async () => {
          runtime.fallbackSent += 1;
          return { success: true, providerId: 'system-provider', providerType: 'system', sentAt: new Date() };
        }),
      };
    }),
    getConfigFingerprint: () => 'system-config',
  },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  getConnection: vi.fn(async () => ({ transaction: async (operation: (trx: {}) => Promise<unknown>) => operation({}) })),
  isTenantSuspended: vi.fn(async () => false),
  tenantDb: () => ({
    table: (table: string) => {
      if (table === 'tenant_email_settings') {
        const predicates: Array<[string, unknown]> = [];
        const query: any = {
          first: vi.fn(async () => runtime.settingsRow),
          forUpdate: () => query,
          where: (column: string, value: unknown) => { predicates.push([column, value]); return query; },
          whereRaw: (_sql: string, bindings: unknown[]) => {
            predicates.push(['provider_configs', JSON.parse(String(bindings[0]))]);
            return query;
          },
          update: vi.fn(async (changes: Record<string, unknown>) => {
            const row = runtime.settingsRow;
            if (runtime.concurrentSettingsRow) {
              runtime.settingsRow = runtime.concurrentSettingsRow;
              runtime.concurrentSettingsRow = null;
              return 0;
            }
            if (!row || predicates.some(([column, value]) => column === 'provider_configs'
              ? JSON.stringify(row.provider_configs) !== JSON.stringify(value)
              : row[column] !== value)) return 0;
            Object.assign(row, changes);
            if (typeof changes.provider_configs === 'string') row.provider_configs = JSON.parse(changes.provider_configs);
            return 1;
          }),
        };
        return query;
      }
      if (table === 'email_sending_logs') {
        return { insert: vi.fn(async (entry: Record<string, any>) => { runtime.logged.push(entry); return 1; }) };
      }
      if (table === 'email_domains') {
        return { where: () => ({ first: vi.fn(async () => null) }) };
      }
      if (table === 'email_providers') {
        return { whereIn: () => ({ where: () => ({ select: async () => [] }) }) };
      }
      if (table === 'boards') {
        return { where: () => ({ first: vi.fn(async () => runtime.boardName ? { board_name: runtime.boardName } : undefined) }) };
      }
      if (table === 'email_sender_addresses') {
        return {
          select: vi.fn(async () => runtime.sender ? [runtime.sender] : []),
          where: () => ({ update: vi.fn(async (entry: Record<string, any>) => { runtime.senderUpdates.push(entry); return 1; }) }),
        };
      }
      if (table === 'email_sender_routes') {
        return { select: vi.fn(async () => []) };
      }
      throw new Error(`Unexpected table in email freshness test: ${table}`);
    },
  }),
}));

vi.mock('../senderIdentity', () => ({
  parseEmailAddress: (value?: string) => value ? { email: value } : null,
  isValidEmailAddress: (value?: string) => Boolean(value && value.includes('@')),
  applyFromNameOverride: (
    address: string | { email: string; name?: string },
    fromName?: string
  ) => {
    const resolved = typeof address === 'string' ? { email: address } : address;
    return fromName?.trim() ? { ...resolved, name: fromName.trim() } : resolved;
  },
  resolveDefaultFromAddress: (settings: Record<string, any> | null, companyName?: string | null) => {
    const provider = settings?.providerConfigs?.find((config: Record<string, any>) => config.isEnabled);
    return {
      email: provider?.config?.from || 'notifications@example.test',
      name: provider?.config?.fromName?.trim() || companyName || 'AlgaPSA Notifications',
    };
  },
  resolveOutboundSender: ({ from, fromName, mailClass }: any, settings: Record<string, any>, companyName?: string | null, boardName?: string | null) => ({
    sender: runtime.sender,
    microsoftProviderId: null,
    from: from ?? {
      email: settings.providerConfigs?.find((config: any) => config.isEnabled)?.config?.from || 'notifications@example.test',
      name: fromName || runtime.routeDisplayName || settings.providerConfigs?.find((config: any) => config.isEnabled)?.config?.fromName || (mailClass === 'ticket' ? boardName || 'Support' : companyName || 'AlgaPSA Notifications'),
    },
  }),
  resolveTenantCompanyName: vi.fn(async () => runtime.companyName),
}));

vi.mock('../providers/EmailProviderManager', () => ({
  EmailProviderManager: class {
    private provider: Record<string, any> | null = null;

    async initialize(settings: Record<string, any>) {
      runtime.initializedSettings.push(settings);
      const config = settings.providerConfigs.find((candidate: Record<string, any>) => candidate.isEnabled);
      const bindingError = verifyProviderSecretFingerprint(settings as any);
      if (bindingError) {
        throw new EmailProviderError(bindingError, config.providerId, config.providerType, false, 'SECRET_IDENTITY_MISMATCH');
      }
      if (runtime.initializationErrorCode) {
        throw new EmailProviderError('SMTP initialization failed', config.providerId, config.providerType, false, runtime.initializationErrorCode);
      }
      if (runtime.initializationError) throw runtime.initializationError;
      runtime.smtpTransports += 1;
      const capturedConfig = { ...config.config };
      this.provider = {
        providerId: config.providerId,
        providerType: config.providerType,
        sendEmail: vi.fn(async (message: Record<string, any>) => {
          runtime.sent.push({ config: capturedConfig, message });
          return {
            success: true,
            messageId: `message-${runtime.sent.length}`,
            providerId: config.providerId,
            providerType: config.providerType,
            sentAt: new Date(),
          };
        }),
      };
    }

    async getAvailableProviders() {
      return this.provider ? [this.provider] : [];
    }
  },
}));

import { TenantEmailService } from '../TenantEmailService';

function buildSettingsRow(
  config: { password: string; from: string; fromName: string },
  updatedAt = new Date('2026-08-04T12:00:00.000Z')
) {
  const providerConfig: Record<string, any> = {
    host: 'smtp.example.test',
    port: 587,
    username: 'mailer',
    ...config,
  };
  if (providerConfig.password) {
    providerConfig.__secretFingerprint = connectionFingerprint(providerConfig, 'smtp');
  }
  return {
    tenant: 'tenant-settings-freshness',
    default_from_domain: 'example.test',
    ticketing_from_email: 'tickets@example.test',
    ticketing_from_name: 'Ticket Support',
    custom_domains: [],
    email_provider: 'smtp',
    provider_configs: [{
      providerId: 'smtp-provider',
      providerType: 'smtp',
      isEnabled: true,
      config: providerConfig,
    }],
    tracking_enabled: false,
    created_at: new Date('2026-08-04T12:00:00.000Z'),
    updated_at: updatedAt,
  };
}

describe('TenantEmailService settings freshness', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    runtime.initializedSettings.length = 0;
    runtime.sent.length = 0;
    runtime.companyName = 'Example MSP';
    runtime.settingsRow = buildSettingsRow({
      password: 'old-password',
      from: 'old-notifications@example.test',
      fromName: 'Old Notifications',
    });
    runtime.concurrentSettingsRow = null;
    runtime.sender = null;
    runtime.logged.length = 0;
    runtime.senderUpdates.length = 0;
    runtime.boardName = 'General Support';
    runtime.routeDisplayName = null;
    runtime.enterprise = false;
    runtime.initializationErrorCode = null;
    runtime.initializationError = null;
    runtime.fallbackCreated = 0;
    runtime.fallbackSent = 0;
    runtime.smtpTransports = 0;
    process.env.EMAIL_FROM = 'system@example.test';
    await TenantEmailService.invalidateTenantSettings('tenant-settings-freshness');
  });

  it('reloads provider credentials and notification identity on a reused instance', async () => {
    const service = TenantEmailService.getInstance('tenant-settings-freshness');
    const params = {
      mailClass: 'general' as const,
      tenantId: 'tenant-settings-freshness',
      to: 'client@example.test',
      subject: 'Status update',
      html: '<p>Status update</p>',
    };

    await expect(service.sendEmail(params)).resolves.toMatchObject({ success: true });

    // Keep updated_at unchanged deliberately: freshness is based on the actual
    // persisted provider settings, not a timestamp or optimistic UI state.
    runtime.settingsRow = buildSettingsRow({
      password: 'new-password',
      from: 'new-notifications@example.test',
      fromName: 'New Notifications',
    });

    await expect(service.sendEmail(params)).resolves.toMatchObject({ success: true });
    await expect(service.sendEmail(params)).resolves.toMatchObject({ success: true });

    expect(TenantEmailService.getInstance('tenant-settings-freshness')).toBe(service);
    expect(runtime.initializedSettings).toHaveLength(2);
    expect(runtime.sent.map(send => ({
      password: send.config.password,
      from: send.message.from,
    }))).toEqual([
      {
        password: 'old-password',
        from: { email: 'old-notifications@example.test', name: 'Old Notifications' },
      },
      {
        password: 'new-password',
        from: { email: 'new-notifications@example.test', name: 'New Notifications' },
      },
      {
        password: 'new-password',
        from: { email: 'new-notifications@example.test', name: 'New Notifications' },
      },
    ]);
  });

  it('rebuilds the provider when a secret reference rotates, even if updated_at is unchanged', async () => {
    const withRef = (ref: string) => {
      const row = buildSettingsRow({ password: '', from: 'refs@example.test', fromName: 'Refs' });
      const config = row.provider_configs[0].config as Record<string, any>;
      delete config.password;
      config.secretRefs = { password: ref };
      return row;
    };
    runtime.settingsRow = withRef('email_outbound_smtp_password_00000000-0000-4000-8000-000000000001');
    const service = TenantEmailService.getInstance('tenant-settings-freshness');
    const params = {
      mailClass: 'general' as const,
      tenantId: 'tenant-settings-freshness',
      to: 'client@example.test',
      subject: 'Status update',
      html: '<p>Status update</p>',
    };

    await service.sendEmail(params);
    await service.sendEmail(params);
    expect(runtime.initializedSettings).toHaveLength(1);

    runtime.settingsRow = withRef('email_outbound_smtp_password_00000000-0000-4000-8000-000000000002');
    await service.sendEmail(params);
    expect(runtime.initializedSettings).toHaveLength(2);
    expect(runtime.initializedSettings[1].providerConfigs[0].config.secretRefs.password).toMatch(/000000000002$/);
  });

  it('uses the ticket board name for From when route and sender names are absent', async () => {
    runtime.settingsRow = buildSettingsRow({ password: 'password', from: 'shared@example.test', fromName: '' });
    const service = TenantEmailService.getInstance('tenant-settings-freshness');
    await expect(service.sendEmail({
      tenantId: 'tenant-settings-freshness', mailClass: 'ticket', boardId: 'board-1',
      to: 'client@example.test', subject: 'Comment', html: '<p>Comment</p>',
    })).resolves.toMatchObject({ success: true });
    expect(runtime.sent.at(-1)?.message.from).toEqual({ email: 'shared@example.test', name: 'General Support' });
  });

  it('binds a legacy stored SMTP credential once from its persisted row and sends with it', async () => {
    runtime.settingsRow = buildSettingsRow({ password: 'legacy-password', from: 'saved@example.test', fromName: '' });
    delete runtime.settingsRow.provider_configs[0].config.__secretFingerprint;
    const service = TenantEmailService.getInstance('tenant-settings-freshness');

    await expect(service.sendEmail({
      tenantId: 'tenant-settings-freshness', mailClass: 'general',
      to: 'client@example.test', subject: 'Legacy credential', html: '<p>Sent</p>',
    })).resolves.toMatchObject({ success: true });

    expect(runtime.settingsRow.provider_configs[0].config.password).toBe('legacy-password');
    expect(runtime.settingsRow.provider_configs[0].config.__secretFingerprint).toBe(
      connectionFingerprint(runtime.settingsRow.provider_configs[0].config, 'smtp', 'smtp-provider'),
    );
    expect(runtime.sent).toHaveLength(1);
    expect(runtime.initializedSettings[0].providerConfigs[0].config.password).toBe('legacy-password');
  });

  it('keeps the initial legacy binding across later endpoint changes and permits explicit replacement credentials', async () => {
    runtime.settingsRow = buildSettingsRow({ password: 'legacy-password', from: 'saved@example.test', fromName: '' });
    delete runtime.settingsRow.provider_configs[0].config.__secretFingerprint;

    const testKnex = { transaction: async (operation: (trx: {}) => Promise<unknown>) => operation({}) } as any;
    const settings = await TenantEmailService.getTenantEmailSettings('tenant-settings-freshness', testKnex);
    const originalFingerprint = settings?.providerConfigs[0].config.__secretFingerprint;
    runtime.settingsRow.provider_configs[0].config.host = 'smtp.concurrent-change.test';

    expect(settings?.providerConfigs[0].config.host).toBe('smtp.example.test');
    expect(originalFingerprint).toBe(connectionFingerprint(settings!.providerConfigs[0].config, 'smtp', 'smtp-provider'));
    const repeatedSettings = await TenantEmailService.getTenantEmailSettings('tenant-settings-freshness', testKnex);
    expect(repeatedSettings?.providerConfigs[0].config.__secretFingerprint).toBe(originalFingerprint);

    const sendResult = await TenantEmailService.getInstance('tenant-settings-freshness').sendEmail({
      tenantId: 'tenant-settings-freshness', mailClass: 'general', to: 'client@example.test',
      subject: 'Changed endpoint', html: '<p>Must reject</p>',
    });
    const testResult = await TenantEmailService.testConnection('tenant-settings-freshness');
    expect(sendResult).toMatchObject({ success: false, error: expect.stringContaining('Credentials no longer match this server') });
    expect(testResult).toMatchObject({ success: false, error: expect.stringContaining('Credentials no longer match this server') });
    expect(runtime.smtpTransports).toBe(0);
    expect(runtime.sent).toHaveLength(0);

    const replacement = buildSettingsRow({ password: 'replacement-password', from: 'saved@example.test', fromName: '' });
    replacement.provider_configs[0].config.host = 'smtp.concurrent-change.test';
    replacement.provider_configs[0].config.__secretFingerprint = connectionFingerprint(replacement.provider_configs[0].config, 'smtp', 'smtp-provider');
    runtime.settingsRow = replacement;
    await expect(TenantEmailService.getInstance('tenant-settings-freshness').sendEmail({
      tenantId: 'tenant-settings-freshness', mailClass: 'general', to: 'client@example.test',
      subject: 'Replacement credential', html: '<p>Can send</p>',
    })).resolves.toMatchObject({ success: true });
    expect(runtime.sent.at(-1)?.config.password).toBe('replacement-password');
  });

  it('keeps a route display name ahead of the ticket board name', async () => {
    runtime.settingsRow = buildSettingsRow({ password: 'password', from: 'shared@example.test', fromName: '' });
    runtime.routeDisplayName = 'Ticket Desk';
    const service = TenantEmailService.getInstance('tenant-settings-freshness');
    await expect(service.sendEmail({
      tenantId: 'tenant-settings-freshness', mailClass: 'ticket', boardId: 'board-1',
      to: 'client@example.test', subject: 'Comment', html: '<p>Comment</p>',
    })).resolves.toMatchObject({ success: true });
    expect(runtime.sent.at(-1)?.message.from).toEqual({ email: 'shared@example.test', name: 'Ticket Desk' });
  });

  it('falls back to Support when the ticket board row is missing', async () => {
    runtime.settingsRow = buildSettingsRow({ password: 'password', from: 'shared@example.test', fromName: '' });
    runtime.boardName = null;
    const service = TenantEmailService.getInstance('tenant-settings-freshness');
    await expect(service.sendEmail({
      tenantId: 'tenant-settings-freshness', mailClass: 'ticket', boardId: 'missing-board',
      to: 'client@example.test', subject: 'Comment', html: '<p>Comment</p>',
    })).resolves.toMatchObject({ success: true });
    expect(runtime.sent.at(-1)?.message.from).toEqual({ email: 'shared@example.test', name: 'Support' });
  });

  it('refreshes configuration preflights after another process creates settings', async () => {
    runtime.settingsRow = null;
    const service = TenantEmailService.getInstance('tenant-settings-freshness');

    await expect(service.isConfigured()).resolves.toBe(false);
    runtime.settingsRow = buildSettingsRow({
      password: 'created-password',
      from: 'created-notifications@example.test',
      fromName: 'Created Notifications',
    }, new Date('2026-08-04T12:05:00.000Z'));

    await expect(service.isConfigured()).resolves.toBe(true);
    expect(runtime.initializedSettings).toHaveLength(1);
    expect(runtime.initializedSettings[0].providerConfigs[0].config.password).toBe('created-password');
  });

  it('treats a settings save as a cross-process provider refresh signal', async () => {
    const service = TenantEmailService.getInstance('tenant-settings-freshness');

    await expect(service.isConfigured()).resolves.toBe(true);
    runtime.settingsRow = buildSettingsRow({
      password: 'old-password',
      from: 'old-notifications@example.test',
      fromName: 'Old Notifications',
    }, new Date('2026-08-04T12:10:00.000Z'));
    await expect(service.isConfigured()).resolves.toBe(true);

    expect(runtime.initializedSettings).toHaveLength(2);
  });

  it('keeps an in-flight send paired with the provider settings it resolved', async () => {
    const service = TenantEmailService.getInstance('tenant-settings-freshness');
    let releaseTemplate!: () => void;
    let markTemplateStarted!: () => void;
    const templateStarted = new Promise<void>((resolve) => {
      markTemplateStarted = resolve;
    });
    const templateRelease = new Promise<void>((resolve) => {
      releaseTemplate = resolve;
    });

    const firstSend = service.sendEmail({
      mailClass: 'general',
      tenantId: 'tenant-settings-freshness',
      to: 'first@example.test',
      templateProcessor: {
        process: async () => {
          markTemplateStarted();
          await templateRelease;
          return { subject: 'First', html: '<p>First</p>', text: 'First' };
        },
      },
    });
    await templateStarted;

    runtime.settingsRow = buildSettingsRow({
      password: 'new-password',
      from: 'new-notifications@example.test',
      fromName: 'New Notifications',
    });
    await service.sendEmail({
      mailClass: 'general',
      tenantId: 'tenant-settings-freshness',
      to: 'second@example.test',
      subject: 'Second',
      html: '<p>Second</p>',
    });

    releaseTemplate();
    await firstSend;

    expect(runtime.sent.map(send => ({
      password: send.config.password,
      from: send.message.from,
    }))).toEqual([
      {
        password: 'new-password',
        from: { email: 'new-notifications@example.test', name: 'New Notifications' },
      },
      {
        password: 'old-password',
        from: { email: 'old-notifications@example.test', name: 'Old Notifications' },
      },
    ]);
  });

  it('fails a Resend send after its domain is removed, marks the sender failed, logs it, and never falls back', async () => {
    runtime.sender = {
      tenant: 'tenant-settings-freshness',
      sender_id: 'sender-1',
      email_address: 'support@removed.example',
      display_name: 'Support',
      verification_status: 'verified',
    };
    runtime.settingsRow = buildSettingsRow({ password: 'key', from: 'support@removed.example', fromName: 'Support' });
    runtime.settingsRow.email_provider = 'resend';
    runtime.settingsRow.provider_configs[0].providerType = 'resend';
    runtime.settingsRow.provider_configs[0].config.__secretFingerprint = connectionFingerprint(runtime.settingsRow.provider_configs[0].config, 'resend', runtime.settingsRow.provider_configs[0].providerId);

    const service = TenantEmailService.getInstance('tenant-settings-freshness');
    await expect(service.sendEmail({
      mailClass: 'ticket',
      senderId: 'sender-1',
      to: 'client@example.test',
      subject: 'Ticket update',
      html: '<p>Ticket update</p>',
    })).rejects.toThrow(/domain is no longer verified/);

    expect(runtime.senderUpdates).toContainEqual(expect.objectContaining({ verification_status: 'failed' }));
    expect(runtime.logged).toContainEqual(expect.objectContaining({ status: 'failed', provider_id: 'sender-validation' }));
    expect(runtime.sent).toHaveLength(0);
  });

  it('refuses a mutated persisted SMTP host in Enterprise mode without fallback on send', async () => {
    runtime.enterprise = true;
    runtime.settingsRow = buildSettingsRow({ password: 'stored-password', from: 'alerts@example.test', fromName: 'Alerts' });
    runtime.settingsRow.provider_configs[0].config.host = 'smtp.changed-in-database.test';

    const service = TenantEmailService.getInstance('tenant-settings-freshness');
    const result = await service.sendEmail({
      mailClass: 'general', tenantId: 'tenant-settings-freshness', to: 'client@example.test',
      subject: 'Status update', html: '<p>Status update</p>',
    });

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Credentials no longer match this server') });
    expect(runtime.fallbackCreated).toBe(0);
    expect(runtime.fallbackSent).toBe(0);
    expect(runtime.smtpTransports).toBe(0);
    expect(runtime.sent).toHaveLength(0);
  });

  it('refuses a mutated persisted SMTP host in testConnection before transport initialization', async () => {
    runtime.enterprise = true;
    runtime.settingsRow = buildSettingsRow({ password: 'stored-password', from: 'alerts@example.test', fromName: 'Alerts' });
    runtime.settingsRow.provider_configs[0].config.host = 'smtp.changed-in-database.test';

    const result = await TenantEmailService.testConnection('tenant-settings-freshness');

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Credentials no longer match this server') });
    expect(runtime.fallbackCreated).toBe(0);
    expect(runtime.fallbackSent).toBe(0);
    expect(runtime.smtpTransports).toBe(0);
  });

  it.each(['send', 'testConnection'] as const)('rejects a database-mutated alias-backed Resend provider id before %s initializes a transport', async (operation) => {
    runtime.enterprise = true;
    runtime.settingsRow = buildSettingsRow({ password: 'temporary', from: 'alerts@example.test', fromName: 'Alerts' });
    runtime.settingsRow.email_provider = 'resend';
    const provider = runtime.settingsRow.provider_configs[0];
    provider.providerType = 'resend';
    delete provider.config.password;
    provider.config.api_key = 'synthetic-resend-secret';
    provider.config.__secretFingerprint = connectionFingerprint(provider.config, 'resend', provider.providerId);
    provider.providerId = 'reused-resend-provider-id';

    const result = operation === 'send'
      ? await TenantEmailService.getInstance('tenant-settings-freshness').sendEmail({
          mailClass: 'general', tenantId: 'tenant-settings-freshness', to: 'client@example.test',
          subject: 'Status update', html: '<p>Status update</p>',
        })
      : await TenantEmailService.testConnection('tenant-settings-freshness');

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Credentials no longer match this server') });
    expect(runtime.smtpTransports).toBe(0);
    expect(runtime.fallbackCreated).toBe(0);
    expect(runtime.fallbackSent).toBe(0);
    expect(runtime.sent).toHaveLength(0);
  });

  it('does not fall back after an already initialized service observes a persisted host mutation', async () => {
    runtime.enterprise = true;
    runtime.settingsRow = buildSettingsRow({ password: 'stored-password', from: 'alerts@example.test', fromName: 'Alerts' });
    const service = TenantEmailService.getInstance('tenant-settings-freshness');
    const params = {
      mailClass: 'general' as const, tenantId: 'tenant-settings-freshness', to: 'client@example.test',
      subject: 'Status update', html: '<p>Status update</p>',
    };

    await expect(service.sendEmail(params)).resolves.toMatchObject({ success: true });
    expect(runtime.smtpTransports).toBe(1);
    runtime.settingsRow.provider_configs[0].config.host = 'smtp.changed-in-database.test';
    const transportsBeforeMutationSend = runtime.smtpTransports;

    const result = await service.sendEmail(params);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Credentials no longer match this server') });
    expect(runtime.smtpTransports).toBe(transportsBeforeMutationSend);
    expect(runtime.fallbackCreated).toBe(0);
    expect(runtime.fallbackSent).toBe(0);
    expect(runtime.sent).toHaveLength(1);
  });

  it('preserves Enterprise system fallback for an ordinary provider initialization failure', async () => {
    runtime.enterprise = true;
    runtime.initializationErrorCode = 'INIT_FAILED';
    runtime.settingsRow = buildSettingsRow({ password: 'stored-password', from: 'alerts@example.test', fromName: 'Alerts' });

    const result = await TenantEmailService.getInstance('tenant-settings-freshness').sendEmail({
      mailClass: 'general', tenantId: 'tenant-settings-freshness', to: 'client@example.test',
      subject: 'Status update', html: '<p>Status update</p>',
    });

    expect(result).toMatchObject({ success: true });
    expect(runtime.fallbackCreated).toBe(1);
    expect(runtime.fallbackSent).toBe(1);
  });

  it('projects Microsoft initialization exceptions through tenant and base service loggers', async () => {
    const sensitive = 'synthetic-sensitive-initialization-error';
    const requestId = 'af5437e9-0a6f-4fb1-b447-de0044ba48db';
    Object.assign(runtime.settingsRow!, {
      email_provider: 'microsoft',
      provider_configs: [{
        providerId: 'microsoft-provider', providerType: 'microsoft', isEnabled: true,
        config: { inboundProviderId: 'inbound-provider' },
      }],
    });
    runtime.initializationError = Object.assign(new Error(sensitive), {
      response: {
        status: 403,
        headers: { 'request-id': requestId, authorization: sensitive },
        data: { error: { code: 'ErrorAccessDenied', message: sensitive } },
      },
    });

    const result = await TenantEmailService.getInstance('tenant-settings-freshness').sendEmail({
      mailClass: 'general', tenantId: 'tenant-settings-freshness', to: 'client@example.test',
      subject: 'Status update', html: '<p>Status update</p>',
    });

    expect(result).toMatchObject({
      success: false, error: `Email provider not ready: ${sensitive}`,
      metadata: { definitelyNotSent: true, retryable: true, errorCode: 'PROVIDER_NOT_READY' },
    });
    const diagnostics = { status: 403, code: 'ErrorAccessDenied', requestId };
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      ['[TenantEmailService[tenant-settings-freshness]] Failed to initialize tenant provider:', diagnostics],
      ['[TenantEmailService[tenant-settings-freshness]] Failed to initialize email provider:', diagnostics],
    ]);
    expect(vi.mocked(logger.warn).mock.calls).toContainEqual([
      '[TenantEmailService[tenant-settings-freshness]] Microsoft email provider failed to initialize',
    ]);
    expect(inspect([logger.debug, logger.info, logger.warn, logger.error]
      .flatMap(method => vi.mocked(method).mock.calls), { depth: null, showHidden: true })).not.toContain(sensitive);
  });
});
