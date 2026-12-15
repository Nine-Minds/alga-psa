/**
 * alga-2026-0002379 — the terminal step of a "new ticket -> email" workflow.
 *
 * Proves the `email.send` action handler is reached with the workflow's input and
 * hands the rendered message to TenantEmailService, and that the two customer-side
 * gates (missing `email:process` for the workflow publisher, missing tenant email
 * settings) fail loudly with a specific error instead of silently doing nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Registered = { id: string; inputSchema: { parse: (v: unknown) => any }; handler: (input: any, ctx: any) => Promise<any> };
const registered: Registered[] = [];

const requirePermissionMock = vi.fn();
const writeRunAuditMock = vi.fn();
const sendEmailMock = vi.fn();
const getTenantEmailSettingsMock = vi.fn();
const getAvailableProvidersMock = vi.fn();
const contactsRowsMock = vi.fn();

const TENANT = '91a53464-0b67-4e3f-ae88-922d9c5af6ed';
const tx = { tenantId: TENANT, trx: {}, actorUserId: 'user-1' };
let activeTransactionDepth = 0;

vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn((_trx: unknown, tenantId: string) => ({
    table: (tableName: string) => {
      if (tableName === 'contacts') {
        return {
          whereIn: (_col: string, ids: string[]) => ({
            select: () => contactsRowsMock(tenantId, ids),
          }),
        };
      }
      throw new Error(`Unexpected table ${tableName}`);
    },
  })),
}));

vi.mock('../../../registries/actionRegistry', () => ({
  getActionRegistryV2: () => ({ register: (a: Registered) => registered.push(a) }),
}));

vi.mock('../../../registries/workflowEmailRegistry', () => ({
  getWorkflowEmailProvider: () => ({
    TenantEmailService: Object.assign(
      class {},
      {
        getTenantEmailSettings: (...a: unknown[]) => getTenantEmailSettingsMock(...a),
        getInstance: () => ({ sendEmail: (...a: unknown[]) => sendEmailMock(...a) }),
      }
    ),
    StaticTemplateProcessor: class {
      constructor(private s: string, private h: string, private t?: string) {}
      async process({ templateData }: { templateData: Record<string, unknown> }) {
        const fill = (x?: string) => x?.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(templateData[k] ?? ''));
        return { subject: fill(this.s), html: fill(this.h), text: fill(this.t) };
      }
    },
    EmailProviderManager: class {
      async initialize() {}
      getAvailableProviders = (...a: unknown[]) => getAvailableProvidersMock(...a);
    },
  }),
}));

vi.mock('../shared', async () => {
  const actual = await vi.importActual<typeof import('../shared')>('../shared');
  return {
    ...actual,
    withTenantTransaction: async (_ctx: unknown, fn: (t: typeof tx) => Promise<unknown>) => {
      activeTransactionDepth += 1;
      try {
        return await fn(tx);
      } finally {
        activeTransactionDepth -= 1;
      }
    },
    requirePermission: (...a: unknown[]) => requirePermissionMock(...a),
    writeRunAudit: (...a: unknown[]) => writeRunAuditMock(...a),
  };
});

const ctx = { tenantId: TENANT, runId: 'run-1', stepPath: 'root.steps[1]' };
const input = {
  to: [{ email: 'dl@aja.example' }],
  subject: 'New ticket {{ticket}}',
  html: '<p>{{ticket}}</p>',
  template_data: { ticket: 'T-100' },
};

async function getHandler() {
  registered.length = 0;
  const { registerEmailActions } = await import('../email');
  registerEmailActions();
  const action = registered.find((a) => a.id === 'email.send');
  expect(action).toBeDefined();
  return action!;
}

describe('email.send handler (alga-2026-0002379)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeTransactionDepth = 0;
    requirePermissionMock.mockResolvedValue(undefined);
    getTenantEmailSettingsMock.mockResolvedValue({ providerConfigs: [{ providerId: 'p1' }], outboundSenders: [] });
    getAvailableProvidersMock.mockResolvedValue([{ capabilities: { supportsAttachments: true } }]);
    sendEmailMock.mockResolvedValue({ success: true, messageId: 'm-1', providerId: 'p1', providerType: 'smtp', sentAt: new Date().toISOString() });
    contactsRowsMock.mockResolvedValue([]);
  });

  it('checks email:process, renders the template and sends through TenantEmailService', async () => {
    const action = await getHandler();
    const out = await action.handler(action.inputSchema.parse(input), ctx);

    expect(requirePermissionMock).toHaveBeenCalledWith(ctx, tx, { resource: 'email', action: 'process' });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[0][0]).toMatchObject({
      to: [{ email: 'dl@aja.example' }],
      subject: 'New ticket T-100',
      html: '<p>T-100</p>',
    });
    expect(out).toMatchObject({ success: true, message_id: 'm-1', status: 'sent' });
    expect(writeRunAuditMock).toHaveBeenCalled();
  });

  it('fails visibly (PERMISSION_DENIED) and sends nothing when the workflow publisher lacks email:process', async () => {
    requirePermissionMock.mockRejectedValue({ category: 'ActionError', code: 'PERMISSION_DENIED', message: 'Permission denied: email:process' });
    const action = await getHandler();

    await expect(action.handler(action.inputSchema.parse(input), ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('fails visibly when tenant email settings are missing', async () => {
    getTenantEmailSettingsMock.mockResolvedValue(null);
    const action = await getHandler();

    await expect(action.handler(action.inputSchema.parse(input), ctx)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Tenant email settings not configured',
    });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('fails visibly when no email provider is enabled', async () => {
    getAvailableProvidersMock.mockResolvedValue([]);
    const action = await getHandler();

    await expect(action.handler(action.inputSchema.parse(input), ctx)).rejects.toMatchObject({
      message: 'No enabled email provider configured',
    });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('requires contact:read when contacts is provided and resolves contacts into To with case-insensitive dedupe', async () => {
    const contactA = '11111111-1111-4111-8111-111111111111';
    const contactB = '22222222-2222-4222-8222-222222222222';
    contactsRowsMock.mockResolvedValue([
      { contact_name_id: contactA, email: 'manager@client.example', full_name: 'Pat Manager', is_inactive: false },
      { contact_name_id: contactB, email: 'LEAD@client.example', full_name: 'Sam Lead', is_inactive: false },
    ]);

    const action = await getHandler();
    const out = await action.handler(
      action.inputSchema.parse({
        contacts: [contactA, contactB],
        cc: [{ email: 'manager@client.example' }, { email: 'other@client.example' }],
        subject: 'Approval needed',
        text: 'Please review',
      }),
      ctx
    );

    expect(requirePermissionMock).toHaveBeenCalledWith(ctx, tx, { resource: 'email', action: 'process' });
    expect(requirePermissionMock).toHaveBeenCalledWith(ctx, tx, { resource: 'contact', action: 'read' });
    expect(contactsRowsMock).toHaveBeenCalledWith(TENANT, [contactA, contactB]);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[0][0]).toMatchObject({
      to: [
        { email: 'manager@client.example', name: 'Pat Manager' },
        { email: 'LEAD@client.example', name: 'Sam Lead' },
      ],
      cc: [{ email: 'other@client.example' }],
    });
    expect(out).toMatchObject({ success: true, status: 'sent' });
  });

  it('fails with PERMISSION_DENIED when contact:read is missing for contacts input', async () => {
    const contactA = '11111111-1111-4111-8111-111111111111';
    requirePermissionMock.mockImplementation(async (_ctx, _tx, perm: { resource: string; action: string }) => {
      if (perm.resource === 'contact' && perm.action === 'read') {
        throw { category: 'ActionError', code: 'PERMISSION_DENIED', message: 'Permission denied: contact:read' };
      }
    });

    const action = await getHandler();
    await expect(
      action.handler(
        action.inputSchema.parse({ contacts: [contactA], subject: 'Hi', text: 'Body' }),
        ctx
      )
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('fails with NOT_FOUND when a contact ID is missing and skips inactive/email-less contacts per on_no_recipients', async () => {
    const missingContact = '33333333-3333-4333-8333-333333333333';
    const inactiveContact = '44444444-4444-4444-8444-444444444444';
    const noEmailContact = '55555555-5555-4555-8555-555555555555';
    const action = await getHandler();

    contactsRowsMock.mockResolvedValueOnce([]);
    await expect(
      action.handler(
        action.inputSchema.parse({ contacts: [missingContact], subject: 'Hi', text: 'Body' }),
        ctx
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', details: { missing_contact_ids: [missingContact] } });

    contactsRowsMock.mockResolvedValue([
      { contact_name_id: inactiveContact, email: 'old@client.example', full_name: 'Old Contact', is_inactive: true },
      { contact_name_id: noEmailContact, email: '  ', full_name: 'No Email', is_inactive: false },
    ]);
    await expect(
      action.handler(
        action.inputSchema.parse({ contacts: [inactiveContact, noEmailContact], subject: 'Hi', text: 'Body' }),
        ctx
      )
    ).rejects.toMatchObject({
      code: 'NO_RECIPIENTS',
      details: {
        skipped_contacts: [
          { contact_id: inactiveContact, reason: 'inactive' },
          { contact_id: noEmailContact, reason: 'no_email' },
        ],
      },
    });

    const skippedOut = await action.handler(
      action.inputSchema.parse({
        contacts: [inactiveContact, noEmailContact],
        on_no_recipients: 'skip',
        subject: 'Hi',
        text: 'Body',
      }),
      ctx
    );
    expect(skippedOut).toMatchObject({ success: true, status: 'skipped', message_id: null });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('commits the preparation transaction before calling TenantEmailService.sendEmail to avoid tenant_email_settings row-lock deadlocks', async () => {
    let txDepthDuringSend: number | null = null;
    sendEmailMock.mockImplementationOnce(async () => {
      txDepthDuringSend = activeTransactionDepth;
      return { success: true, messageId: 'm-no-lock', providerId: 'p1', providerType: 'smtp', sentAt: new Date().toISOString() };
    });

    const action = await getHandler();
    const out = await action.handler(action.inputSchema.parse(input), ctx);

    expect(out).toMatchObject({ success: true, message_id: 'm-no-lock', status: 'sent' });
    expect(txDepthDuringSend).toBe(0);
    expect(activeTransactionDepth).toBe(0);
    expect(writeRunAuditMock).toHaveBeenCalledTimes(1);
  });
});
