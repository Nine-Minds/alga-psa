import { beforeEach, describe, expect, it, vi } from 'vitest';

type TableSeed = { rows?: any[]; first?: any; returned?: any };

const mocks = vi.hoisted(() => ({
  UnsafeUrlError: class UnsafeUrlError extends Error {},
  hasPermission: vi.fn(),
  tables: {} as Record<string, { rows?: any[]; first?: any; returned?: any }>,
  tableCalls: [] as string[],
  updates: [] as Array<[string, any]>,
  merges: [] as Array<[string, any]>,
  inserts: [] as Array<[string, any]>,
  transaction: vi.fn(),
  deleteProvider: vi.fn(),
  initializeProviderWebhook: vi.fn(),
  renewWebhooks: vi.fn(),
  recoverAuthPaused: vi.fn(),
  axiosPost: vi.fn(),
  postSafeOutboundForm: vi.fn(),
  assertPublicHttpsUrl: vi.fn(),
  imapConnect: vi.fn(),
  lookup: vi.fn(),
  secrets: {
    getTenantSecret: vi.fn(),
    setTenantSecret: vi.fn(),
    deleteTenantSecret: vi.fn(),
  },
  sessionUser: { user_id: 'user-1', user_type: 'internal' as 'internal' | 'client', tenant: 'tenant-123' },
}));

function makeTable(name: string) {
  mocks.tableCalls.push(name);
  const seed = () => mocks.tables[name] ?? {};
  const thenable = (value: () => unknown, extra: Record<string, unknown> = {}) => {
    const p: any = Promise.resolve().then(value);
    Object.assign(p, extra);
    return p;
  };
  let providerIds: string[] | undefined;
  const chain: any = {
    whereIn: (_column: string, ids: string[]) => {
      providerIds = ids;
      return chain;
    },
    where: () => chain,
    forUpdate: () => chain,
    orderBy: () => chain,
    // IMAP config reads honour the explicit column list, so a column the loader forgets to
    // select is missing from the result exactly as it would be against Postgres.
    select: (...cols: string[]) => {
      const selectedRow = () => {
        const row = seed().first;
        if (name !== 'imap_email_provider_config' || !row || cols.length === 0) return row;
        return Object.fromEntries(Object.entries(row).filter(([key]) => cols.includes(key)));
      };
      return thenable(() => {
        if (!providerIds) return seed().rows ?? [];
        const row = selectedRow();
        return row && providerIds.includes(row.email_provider_id) ? [row] : [];
      }, { first: async () => selectedRow() });
    },
    first: async () => seed().first,
    update: (values: any) => {
      mocks.updates.push([name, values]);
      return thenable(() => 1, { returning: async () => [seed().returned] });
    },
    insert: (values_ins: any) => (mocks.inserts.push([name, values_ins]), {
      onConflict: () => ({
        merge: (values: any) => {
          mocks.merges.push([name, values]);
          return { returning: async () => [seed().returned] };
        },
      }),
      returning: async () => [seed().returned],
    }),
  };
  return chain;
}

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({
    knex: {
      transaction: async (fn: any) => {
        mocks.transaction();
        return fn({ fn: { now: () => 'NOW' }, raw: (sql: string) => ({ raw: sql }) });
      },
      fn: { now: () => 'NOW' },
    },
  }),
  tenantDb: () => ({ table: (name: string) => makeTable(name) }),
  auditLog: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => async (...args: any[]) =>
    fn({ ...mocks.sessionUser }, { tenant: mocks.sessionUser.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => mocks.secrets }));
vi.mock('@alga-psa/core/net/safeFetch', () => ({
  UnsafeUrlError: mocks.UnsafeUrlError,
  assertPublicHttpsUrl: mocks.assertPublicHttpsUrl,
  postSafeOutboundForm: mocks.postSafeOutboundForm,
}));
vi.mock('axios', () => ({ default: { post: mocks.axiosPost } }));
vi.mock('imapflow', () => ({
  ImapFlow: class {
    commands = new Map();
    connect = mocks.imapConnect;
    logout = vi.fn();
  },
}));
vi.mock('node:dns/promises', () => ({ default: { lookup: mocks.lookup } }));
vi.mock('./setupPubSub', () => ({ setupPubSub: vi.fn() }));
vi.mock('./configureGmailProvider', () => ({ configureGmailProvider: vi.fn() }));
vi.mock('../../services/email/EmailProviderService', () => ({
  EmailProviderService: class {
    deleteProvider = mocks.deleteProvider;
    initializeProviderWebhook = mocks.initializeProviderWebhook;
  },
}));
vi.mock('@alga-psa/shared/services/email/EmailWebhookMaintenanceService', () => ({
  EmailWebhookMaintenanceService: class {
    renewMicrosoftWebhooks = mocks.renewWebhooks;
  },
}));
vi.mock('@alga-psa/shared/services/email/EmailProviderLifecycleService', () => ({
  EmailProviderLifecycleService: class {
    recoverAuthPausedProvider = mocks.recoverAuthPaused;
  },
}));
vi.mock('@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter', () => ({ MicrosoftGraphAdapter: class {} }));
vi.mock('@alga-psa/shared/services/email/microsoftEmailProviderConfig', () => ({ buildMicrosoftEmailProviderConfig: vi.fn() }));
vi.mock('../../lib/microsoft365DiagnosticsResult', () => ({ resolveMicrosoft365DiagnosticsResult: vi.fn(), resolveMicrosoft365DiagnosticsReport: vi.fn() }));
vi.mock('../../lib/microsoftEmailIssuerSelection', () => ({
  MicrosoftEmailIssuerError: class extends Error { code = 'x'; },
  MICROSOFT_EMAIL_ISSUER_ERRORS: {},
  isSameMicrosoftClientId: vi.fn(),
  resolveMicrosoftEmailIssuerChoice: vi.fn(),
}));
vi.mock('./microsoftSenderDeleteGuard', () => ({ getMicrosoftSenderDeleteBlockMessage: () => null }));
vi.mock('../integrations/microsoftActions', () => ({ getMicrosoftEmailSetupMetadataInternal: vi.fn() }));
vi.mock('../../utils/email/webhookHelpers', () => ({ getWebhookBaseUrl: () => 'https://app.example.test' }));
vi.mock('../../utils/email/gmailPubSub', () => ({ gmailSubscriptionName: () => 's', gmailTopicName: () => 't' }));
vi.mock('../../services/email/GmailDiagnosticsService', () => ({ runGmailDeliveryDiagnostics: vi.fn() }));

// Grants exactly the listed "resource:action" permissions.
function grant(...perms: string[]) {
  mocks.hasPermission.mockImplementation(async (_u: any, resource: string, action: string) =>
    perms.includes(`${resource}:${action}`));
}

function seed(tables: Record<string, TableSeed>) {
  for (const key of Object.keys(mocks.tables)) delete mocks.tables[key];
  Object.assign(mocks.tables, tables);
}

const imapPayload = (overrides: Record<string, unknown> = {}) => ({
  tenant: 'tenant-123',
  providerType: 'imap',
  providerName: 'Support',
  mailbox: 'support@example.test',
  isActive: true,
  imapConfig: {
    host: 'imap.example.test',
    port: 993,
    secure: true,
    allow_starttls: false,
    auth_type: 'oauth2' as const,
    username: 'support@example.test',
    oauth_authorize_url: 'https://idp.example.test/authorize',
    oauth_token_url: 'https://idp.example.test/token',
    oauth_client_id: 'client-1',
    folder_filters: ['INBOX'],
    auto_process_emails: true,
    max_emails_per_sync: 5,
    ...overrides,
  },
});

const storedImapRow = {
  oauth_authorize_url: 'https://idp.example.test/authorize',
  oauth_token_url: 'https://idp.example.test/token',
  oauth_client_id: 'client-1',
  oauth_client_secret: 'stored-client-secret',
};

const providerRow = { id: 'prov-1', tenant: 'tenant-123', providerType: 'imap', providerName: 'Support' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tableCalls.length = 0;
  mocks.updates.length = 0;
  mocks.merges.length = 0;
  mocks.inserts.length = 0;
  seed({});
  mocks.sessionUser.user_type = 'internal';
  grant('ticket_settings:read', 'ticket_settings:update');
  mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  mocks.assertPublicHttpsUrl.mockImplementation(async (raw: string) => {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' || url.hostname === '169.254.169.254' || url.hostname.startsWith('10.') ||
      url.hostname.startsWith('[')) throw new mocks.UnsafeUrlError('Unsafe URL');
    const answers = await mocks.lookup(url.hostname);
    if (answers.some((answer: any) => answer.address.startsWith('192.168.') || answer.address.startsWith('127.'))) {
      throw new mocks.UnsafeUrlError('Unsafe URL');
    }
    return { url, address: answers[0].address, family: answers[0].family };
  });
  mocks.secrets.getTenantSecret.mockResolvedValue(undefined);
  mocks.secrets.setTenantSecret.mockResolvedValue(undefined);
  mocks.secrets.deleteTenantSecret.mockResolvedValue(undefined);
  mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at', expires_in: 3600 } });
  mocks.postSafeOutboundForm.mockResolvedValue({ status: 200, data: { access_token: 'at', expires_in: 3600 } });
  mocks.imapConnect.mockResolvedValue(undefined);
  mocks.renewWebhooks.mockResolvedValue([]);
});


const imapInsert = () => mocks.inserts.find(([t]) => t === 'imap_email_provider_config')![1];
const imapMerge = () => mocks.merges.find(([t]) => t === 'imap_email_provider_config')![1];
const seedStored = (stored: string[] | null = null) =>
  seed({
    email_providers: { returned: providerRow },
    imap_email_provider_config: {
      first: storedImapRow,
      returned: { ...storedImapRow, folder_filters: [], trusted_authserv_ids: stored },
    },
  });

describe('IMAP trusted_authserv_ids settings', () => {
  it('create persists a trimmed, lower-cased, de-duplicated list as jsonb', async () => {
    seedStored(['mx.corp.example']);
    const { createEmailProvider } = await import('./emailProviderActions');
    await createEmailProvider(imapPayload({ trusted_authserv_ids: [' MX.Corp.Example ', 'mx.corp.example', '', 'Mail.Other.Example'] }) as any);
    expect(JSON.parse(imapInsert().trusted_authserv_ids)).toEqual(['mx.corp.example', 'mail.other.example']);
    expect(JSON.parse(imapMerge().trusted_authserv_ids)).toEqual(['mx.corp.example', 'mail.other.example']);
  });

  it('create without the field stores null (nothing trusted)', async () => {
    seedStored(null);
    const { createEmailProvider } = await import('./emailProviderActions');
    await createEmailProvider(imapPayload() as any);
    expect(imapInsert().trusted_authserv_ids).toBeNull();
  });

  it('update round-trips: the saved value reaches the form-facing provider', async () => {
    seedStored(['mx.corp.example']);
    const { updateEmailProvider } = await import('./emailProviderActions');
    const result: any = await updateEmailProvider('prov-1', imapPayload({ trusted_authserv_ids: ['mx.corp.example'] }) as any);
    expect(JSON.parse(imapMerge().trusted_authserv_ids)).toEqual(['mx.corp.example']);
    expect(result.provider.imapConfig.trusted_authserv_ids).toEqual(['mx.corp.example']);
  });

  it('update that omits the field keeps the stored column (merge references the existing value)', async () => {
    seedStored(['mx.corp.example']);
    const { updateEmailProvider } = await import('./emailProviderActions');
    await updateEmailProvider('prov-1', imapPayload() as any);
    expect(imapMerge().trusted_authserv_ids).toEqual({ raw: 'imap_email_provider_config.trusted_authserv_ids' });
  });

  it.each([[[]], [null]])('update with %j explicitly clears the column', async (cleared) => {
    seedStored([]);
    const { updateEmailProvider } = await import('./emailProviderActions');
    await updateEmailProvider('prov-1', imapPayload({ trusted_authserv_ids: cleared }) as any);
    expect(imapMerge().trusted_authserv_ids).toBeNull();
  });

  it.each([
    ['whitespace', ['mx corp example']],
    ['semicolon', ['mx.example; dkim=pass']],
    ['equals', ['spf=pass']],
    ['non-string', [42]],
    ['overlong', ['a'.repeat(300)]],
    ['too many', Array.from({ length: 21 }, (_, i) => `mx${i}.example`)],
  ])('rejects %s input without writing', async (_label, ids) => {
    seedStored([]);
    const { updateEmailProvider } = await import('./emailProviderActions');
    const result: any = await updateEmailProvider('prov-1', imapPayload({ trusted_authserv_ids: ids }) as any);
    expect(result.actionError ?? result.error ?? JSON.stringify(result)).toMatch(/authserv-id/i);
    expect(mocks.merges).toEqual([]);
    expect(mocks.inserts.filter(([t]) => t === 'imap_email_provider_config')).toEqual([]);
  });

  it('the provider list returns the stored list, so the edit form shows it and saving does not wipe it', async () => {
    seed({
      email_providers: { rows: [providerRow] },
      imap_email_provider_config: {
        first: {
          email_provider_id: 'prov-1',
          tenant: 'tenant-123',
          host: 'imap.example.test',
          username: 'support@example.test',
          folder_filters: [],
          trusted_authserv_ids: ['mx.corp.example'],
        },
      },
    });
    const { getEmailProviders } = await import('./emailProviderActions');
    const result: any = await getEmailProviders();
    expect(result.providers).toHaveLength(1);
    expect(result.providers[0].imapConfig.host).toBe('imap.example.test');
    expect(result.providers[0].imapConfig.trusted_authserv_ids).toEqual(['mx.corp.example']);
  });
});
