import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The send handler, with every edge it has to get right:
 *   - the owner's access is re-checked in full before anything renders, and each
 *     refusal pauses with its own reason;
 *   - a mid-run refusal sends NOTHING;
 *   - a recipient who stopped qualifying is skipped and recorded, not fatal;
 *   - the attachment content is the report's own CSV/PDF;
 *   - a failure is recorded, counted, and auto-pauses past the threshold.
 */

const mocks = vi.hoisted(() => ({
  runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<unknown>) => callback()),
  getConnection: vi.fn(async () => ({ fn: { now: () => 'now()' } })),
  runWithApiKeyUser: vi.fn(async (_user: unknown, fn: () => Promise<unknown>) => fn()),
  getUserWithRoles: vi.fn(),
  resolveEffectiveTimeZone: vi.fn(async () => 'UTC'),
  localDateForInstant: vi.fn(() => ({ toString: () => '2026-03-11' })),
  sendEmail: vi.fn(async () => ({ success: true })),
  getTenantDefaultLocale: vi.fn(async () => 'en'),
  resolveEmailLocale: vi.fn(async () => 'en'),
  resolveTenantAppBase: vi.fn(async () => ({ source: 'canonical', baseUrl: 'https://app.example.test' })),
  getServerTranslation: vi.fn(async () => ({
    // Echo the defaultValue so the assertions read as product copy.
    t: (key: string, options?: Record<string, unknown>) =>
      String(options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name) => String(options?.[name] ?? '')),
  })),
  findScheduleRow: vi.fn(),
  checkScheduledReportAccess: vi.fn(async () => ({ ok: true })),
  resolveTenantEntitlement: vi.fn(async () => ({ productCode: 'psa', tier: 'pro' })),
  qualifyRecipients: vi.fn(),
  recordRun: vi.fn(async () => undefined),
  recordRunOutcome: vi.fn(async () => undefined),
  setSchedulePaused: vi.fn(async () => undefined),
  findReportRunner: vi.fn(),
  getBrowser: vi.fn(),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@alga-psa/auth', () => ({
  runWithApiKeyUser: mocks.runWithApiKeyUser,
}));
vi.mock('@alga-psa/db', () => ({
  getUserWithRoles: mocks.getUserWithRoles,
  localDateForInstant: mocks.localDateForInstant,
  resolveEffectiveTimeZone: mocks.resolveEffectiveTimeZone,
}));
vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { getInstance: () => ({ sendEmail: mocks.sendEmail }) },
}));
vi.mock('@alga-psa/email/templateProcessors', () => ({
  LanguageAwareTemplateProcessor: class {
    constructor(
      public knex: unknown,
      public templateName: string,
      public derive: () => Record<string, unknown>,
    ) {}
  },
}));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getTenantDefaultLocale: mocks.getTenantDefaultLocale,
  resolveEmailLocale: mocks.resolveEmailLocale,
}));
vi.mock('@alga-psa/tenancy/server', () => ({
  resolveTenantAppBase: mocks.resolveTenantAppBase,
}));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: mocks.getServerTranslation,
}));
vi.mock('@alga-psa/billing/services/browserPoolService', () => ({
  browserPoolService: {
    getBrowser: mocks.getBrowser,
    releaseBrowser: vi.fn(async () => undefined),
  },
}));
vi.mock('@alga-psa/core/rendering/isolatedRendering', () => ({
  configureIsolatedPage: vi.fn(async () => undefined),
  prepareHtmlForIsolatedRendering: vi.fn(async (html: string) => html),
}));
vi.mock('@alga-psa/reporting/lib/schedulable/runtime', () => ({
  findReportRunner: (...args: unknown[]) => mocks.findReportRunner(...args),
}));
vi.mock('@alga-psa/reporting/lib/schedulable', async () => {
  // The pure pieces (catalog, document renderers, constants) are the real ones:
  // the attachment assertions below are worth nothing against a fake renderer.
  const catalog = await import('../../../../../packages/reporting/src/lib/schedulable/catalog');
  const document = await import('../../../../../packages/reporting/src/lib/schedulable/document');
  const types = await import('../../../../../packages/reporting/src/lib/schedulable/types');
  return {
    ...catalog,
    ...document,
    MAX_CONSECUTIVE_FAILURES: types.MAX_CONSECUTIVE_FAILURES,
    findScheduleRow: mocks.findScheduleRow,
    checkScheduledReportAccess: mocks.checkScheduledReportAccess,
    resolveTenantEntitlement: mocks.resolveTenantEntitlement,
    qualifyRecipients: mocks.qualifyRecipients,
    recordRun: mocks.recordRun,
    recordRunOutcome: mocks.recordRunOutcome,
    setSchedulePaused: mocks.setSchedulePaused,
  };
});
vi.mock('server/src/lib/db', () => ({ runWithTenant: mocks.runWithTenant }));
vi.mock('server/src/lib/db/db', () => ({ getConnection: mocks.getConnection }));

import { reportScheduleSendHandler } from '../../../lib/jobs/handlers/reportScheduleSendHandler';

const TENANT = 'tenant-1';
const SCHEDULE_ID = 'schedule-1';

const OWNER = {
  user_id: 'owner-1',
  tenant: TENANT,
  user_type: 'internal',
  is_inactive: false,
  email: 'owner@example.test',
};

const DOCUMENT = {
  title: 'Ticket Workload',
  subtitle: '2026-03-02 to 2026-03-08',
  metrics: [{ label: 'Created', value: 42 }],
  tables: [
    {
      title: 'Open by status',
      columns: ['Label', 'Count'],
      rows: [['New', 5]],
      emptyMessage: 'No data for this report.',
    },
  ],
};

function scheduleRow(overrides: Record<string, unknown> = {}) {
  return {
    tenant: TENANT,
    schedule_id: SCHEDULE_ID,
    report_id: 'ticket-workload',
    name: 'Weekly workload',
    parameters: { rangeToken: 'previousWeek', filters: {} },
    recurrence: { frequency: 'weekly', weekday: 3 },
    send_time: '07:00',
    formats: { pdf: false, csv: true },
    include_link: true,
    recipients: { userIds: ['u-1'], contactIds: [] },
    owner_user_id: OWNER.user_id,
    created_by: OWNER.user_id,
    is_paused: false,
    paused_reason: null,
    next_run_at: new Date('2026-03-18T07:00:00Z'),
    last_run_at: null,
    last_error: null,
    consecutive_failures: 0,
    ...overrides,
  };
}

function qualified(overrides: Record<string, unknown> = {}) {
  return {
    users: [{ userId: 'u-1', email: 'reader@example.test', name: 'Reader One', locale: null }],
    contacts: [],
    refused: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // The canonical app base the deep link is built from, as the deployment sets it.
  process.env.APP_URL = 'https://app.example.test';
  mocks.runWithTenant.mockImplementation(async (_tenant: string, callback: () => Promise<unknown>) => callback());
  mocks.getConnection.mockResolvedValue({ fn: { now: () => 'now()' } } as never);
  mocks.runWithApiKeyUser.mockImplementation(async (_user: unknown, fn: () => Promise<unknown>) => fn());
  mocks.getUserWithRoles.mockResolvedValue(OWNER);
  mocks.resolveEffectiveTimeZone.mockResolvedValue('UTC');
  mocks.localDateForInstant.mockReturnValue({ toString: () => '2026-03-11' } as never);
  mocks.checkScheduledReportAccess.mockResolvedValue({ ok: true } as never);
  mocks.resolveTenantEntitlement.mockResolvedValue({ productCode: 'psa', tier: 'pro' } as never);
  // clearAllMocks keeps implementations, so every stub a test changes is re-set here.
  mocks.resolveTenantAppBase.mockResolvedValue({ source: 'canonical', baseUrl: '' } as never);
  mocks.getBrowser.mockReset();
  mocks.findScheduleRow.mockResolvedValue(scheduleRow());
  mocks.qualifyRecipients.mockResolvedValue(qualified());
  mocks.sendEmail.mockResolvedValue({ success: true } as never);
  mocks.getServerTranslation.mockResolvedValue({
    t: (key: string, options?: Record<string, unknown>) =>
      String(options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name) => String(options?.[name] ?? '')),
  } as never);
  mocks.findReportRunner.mockReturnValue({
    reportId: 'ticket-workload',
    run: vi.fn(async () => ({ ok: true, document: DOCUMENT })),
  });
});

describe('a successful send', () => {
  it('runs the report as the owner and attaches its CSV', async () => {
    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary).toMatchObject({ scheduleId: SCHEDULE_ID, sent: 1, skipped: 0, paused: null, error: null });
    // The report is executed inside the owner identity override, which is what
    // makes the withAuth actions resolve the owner as their caller.
    expect(mocks.runWithApiKeyUser).toHaveBeenCalledWith(OWNER, expect.any(Function));

    const sent = mocks.sendEmail.mock.calls[0][0] as Record<string, any>;
    expect(sent.to).toBe('reader@example.test');
    expect(sent.mailClass).toBe('general');
    expect(sent.templateProcessor.templateName).toBe('scheduled-report');
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0].filename).toBe('Weekly-workload-2026-03-11.csv');
    expect(sent.attachments[0].contentType).toBe('text/csv; charset=utf-8');
    // The real renderer, so the content is the report's own data.
    expect(sent.attachments[0].content).toContain('Ticket Workload');
    expect(sent.attachments[0].content).toContain('Created');
    expect(sent.attachments[0].content).toContain('New,5');
    // An internal recipient gets the live-report link.
    expect(sent.templateData.reportLink).toBe('https://app.example.test/msp/reports');
    expect(sent.templateData.reportTitle).toBe('Ticket Workload');

    expect(mocks.recordRun).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({
        status: 'succeeded',
        error: null,
        recipientResults: [
          { kind: 'user', id: 'u-1', email: 'reader@example.test', status: 'sent', reason: null },
        ],
      }),
    );
    expect(mocks.setSchedulePaused).not.toHaveBeenCalled();
  });

  it('renders and attaches a PDF when the schedule asks for one', async () => {
    const page = {
      setContent: vi.fn(async () => undefined),
      pdf: vi.fn(async () => Buffer.from('%PDF-1.7 fake')),
      close: vi.fn(async () => undefined),
    };
    const context = { newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    mocks.getBrowser.mockResolvedValue({ createBrowserContext: vi.fn(async () => context) } as never);
    mocks.findScheduleRow.mockResolvedValue(scheduleRow({ formats: { pdf: true, csv: true } }));

    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    const sent = mocks.sendEmail.mock.calls[0][0] as Record<string, any>;
    expect(sent.attachments.map((attachment: any) => attachment.contentType)).toEqual([
      'text/csv; charset=utf-8',
      'application/pdf',
    ]);
    // The HTML handed to the renderer is the document's own.
    expect(page.setContent.mock.calls[0][0]).toContain('Open by status');
    expect(sent.attachments[1].filename).toBe('Weekly-workload-2026-03-11.pdf');
  });

  it('prefers the tenant vanity host for the deep link when one is active', async () => {
    mocks.resolveTenantAppBase.mockResolvedValue({
      source: 'vanity',
      baseUrl: 'https://portal.acme.test',
    } as never);

    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    const sent = mocks.sendEmail.mock.calls[0][0] as Record<string, any>;
    expect(sent.templateData.reportLink).toBe('https://portal.acme.test/msp/reports');
  });

  it('omits the link when the schedule turned it off', async () => {
    mocks.findScheduleRow.mockResolvedValue(scheduleRow({ include_link: false }));

    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    const sent = mocks.sendEmail.mock.calls[0][0] as Record<string, any>;
    expect(sent.templateData.reportLink).toBe('');
  });

  it('withholds the live-report link from a client contact', async () => {
    mocks.qualifyRecipients.mockResolvedValue(
      qualified({
        users: [],
        contacts: [{ contactId: 'c-1', email: 'alice@client-a.test', name: 'Alice A', clientId: 'client-a' }],
      }),
    );

    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    const sent = mocks.sendEmail.mock.calls[0][0] as Record<string, any>;
    expect(sent.to).toBe('alice@client-a.test');
    // An empty string renders the template's link block away entirely.
    expect(sent.templateData.reportLink).toBe('');
  });
});

describe('the owner check', () => {
  const cases: Array<[string, string, string]> = [
    ['inactive', 'owner_inactive', 'The user is deactivated'],
    ['missing_permission', 'owner_lost_permission', 'Missing the reports:read permission'],
    ['tier_not_included', 'tier_not_included', 'needs the pro tier'],
    ['product_not_included', 'product_not_included', 'not part of the algadesk product'],
    ['client_not_in_scope', 'owner_lost_client_access', 'outside the user’s client scope'],
    ['client_narrowed_user', 'owner_lost_client_access', 'covers the whole workspace'],
  ];

  for (const [reason, pausedReason, detail] of cases) {
    it(`pauses with ${pausedReason} when the owner is refused for ${reason}`, async () => {
      mocks.checkScheduledReportAccess.mockResolvedValue({ ok: false, reason, detail } as never);

      const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

      expect(summary.paused).toBe(pausedReason);
      expect(summary.error).toContain(detail);
      expect(mocks.setSchedulePaused).toHaveBeenCalledWith(expect.anything(), TENANT, SCHEDULE_ID, {
        isPaused: true,
        reason: pausedReason,
      });
      // Nothing rendered, nothing sent.
      expect(mocks.sendEmail).not.toHaveBeenCalled();
      expect(mocks.recordRun).toHaveBeenCalledWith(
        expect.anything(),
        TENANT,
        expect.objectContaining({ status: 'failed' }),
      );
    });
  }

  it('pauses with owner_missing when the owner is gone', async () => {
    mocks.getUserWithRoles.mockResolvedValue(null);

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary.paused).toBe('owner_missing');
    expect(summary.error).toContain('no longer exists');
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    // The owner check runs before the report is even looked up.
    expect(mocks.findReportRunner).not.toHaveBeenCalled();
  });

  it('sends nothing and pauses when the report refuses mid-run', async () => {
    // The owner passed the gate but the action itself refused — a client-scope
    // refusal, say. Half a report is not a report.
    mocks.findReportRunner.mockReturnValue({
      reportId: 'ticket-workload',
      run: vi.fn(async () => ({ ok: false, reason: 'it totals the ledgers of every client together' })),
    });

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary.paused).toBe('owner_refused_mid_run');
    expect(summary.error).toContain('totals the ledgers');
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});

describe('recipients re-validated at send time', () => {
  it('skips a recipient who no longer qualifies and records why', async () => {
    mocks.qualifyRecipients.mockResolvedValue(
      qualified({
        refused: [{ kind: 'user', id: 'u-2', reason: 'Missing the reports:read permission' }],
      }),
    );

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    // The qualifying recipient still gets the report; the other is a skip.
    expect(summary).toMatchObject({ sent: 1, skipped: 1, error: null, paused: null });
    expect(mocks.recordRun).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({
        status: 'succeeded',
        recipientResults: expect.arrayContaining([
          {
            kind: 'user',
            id: 'u-2',
            email: null,
            status: 'skipped',
            reason: 'Missing the reports:read permission',
          },
        ]),
      }),
    );
  });

  it('records a contact moved to another client as a skip', async () => {
    mocks.qualifyRecipients.mockResolvedValue(
      qualified({
        users: [],
        refused: [
          { kind: 'contact', id: 'c-1', reason: 'The contact belongs to a different client than the report' },
        ],
      }),
    );

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    // Nobody is left, so the run is a failure that says so — not a silent success.
    expect(summary.sent).toBe(0);
    expect(summary.error).toContain('No recipient');
    expect(mocks.recordRun).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({
        recipientResults: [
          {
            kind: 'contact',
            id: 'c-1',
            email: null,
            status: 'skipped',
            reason: 'The contact belongs to a different client than the report',
          },
        ],
      }),
    );
  });
});

describe('failure handling', () => {
  it('records a delivery failure on the schedule and does not throw', async () => {
    mocks.sendEmail.mockResolvedValue({ success: false, error: 'SMTP 550' } as never);

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary.error).toContain('SMTP 550');
    expect(mocks.recordRunOutcome).toHaveBeenCalledWith(expect.anything(), TENANT, SCHEDULE_ID, {
      ranAt: expect.any(Date),
      error: expect.stringContaining('SMTP 550'),
    });
  });

  it('auto-pauses once the consecutive failures reach the threshold', async () => {
    mocks.sendEmail.mockResolvedValue({ success: false, error: 'SMTP 550' } as never);
    // The reread after recordRunOutcome is what the handler consults.
    mocks.findScheduleRow
      .mockResolvedValueOnce(scheduleRow())
      .mockResolvedValueOnce(scheduleRow({ consecutive_failures: 5 }));

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary.paused).toBe('too_many_failures');
    expect(mocks.setSchedulePaused).toHaveBeenCalledWith(expect.anything(), TENANT, SCHEDULE_ID, {
      isPaused: true,
      reason: 'too_many_failures',
    });
  });

  it('swallows an unexpected throw after recording it, so the runner never loops', async () => {
    mocks.findReportRunner.mockReturnValue({
      reportId: 'ticket-workload',
      run: vi.fn(async () => {
        throw new Error('database unavailable');
      }),
    });

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary.error).toBe('database unavailable');
    expect(mocks.recordRun).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ status: 'failed', error: 'database unavailable' }),
    );
  });

  it('is a no-op when the schedule was deleted between claim and send', async () => {
    mocks.findScheduleRow.mockResolvedValue(null);

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary).toEqual({ scheduleId: SCHEDULE_ID, sent: 0, skipped: 0, paused: null, error: null });
    expect(mocks.recordRun).not.toHaveBeenCalled();
  });

  it('refuses to run without a tenant or a schedule', async () => {
    await expect(reportScheduleSendHandler({ tenantId: '', scheduleId: SCHEDULE_ID })).rejects.toThrow(
      /Tenant ID is required/,
    );
    await expect(reportScheduleSendHandler({ tenantId: TENANT, scheduleId: '' })).rejects.toThrow(
      /Schedule ID is required/,
    );
  });
});
