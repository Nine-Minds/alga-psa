import { renderIsolatedHtmlToPdf } from '@alga-psa/core/rendering/isolatedRendering';
import { parseCSV } from '@alga-psa/core/csvParser';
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
  sendEmail: vi.fn(async (_options: Record<string, any>) => ({ success: true })),
  getTenantDefaultLocale: vi.fn(async () => 'en'),
  resolveEmailLocale: vi.fn(async () => 'en'),
  resolveTenantAppBase: vi.fn(async () => ({ source: 'canonical', baseUrl: 'https://app.example.test' })),
  getServerTranslation: vi.fn(async (_locale: string) => ({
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
  settleDispatch: vi.fn(async () => undefined),
  findReportRunner: vi.fn(),
  getBrowser: vi.fn(),
  resolveEmailNotificationGate: vi.fn(async (..._args: unknown[]) => ({ subtypeId: 7, blocked: null })),
  resolveRecipientEmailNotificationBlock: vi.fn<(...args: any[]) => Promise<any>>(async () => null),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@alga-psa/auth', () => ({
  runWithApiKeyUser: mocks.runWithApiKeyUser,
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: () => ({ first: async () => ({ client_name: 'Northwind' }) }) }),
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
vi.mock('@alga-psa/notifications/notifications/emailNotificationGate', () => ({
  resolveEmailNotificationGate: (...args: unknown[]) => mocks.resolveEmailNotificationGate(...args),
  resolveRecipientEmailNotificationBlock: (...args: unknown[]) =>
    mocks.resolveRecipientEmailNotificationBlock(...args),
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
  renderIsolatedHtmlToPdf: vi.fn(),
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
    REPORT_ACCESS_REFUSAL_LABELS: types.REPORT_ACCESS_REFUSAL_LABELS,
    createReportAccessCaches: () => ({ authorization: undefined, permissions: new Map() }),
    findScheduleRow: mocks.findScheduleRow,
    checkScheduledReportAccess: mocks.checkScheduledReportAccess,
    resolveTenantEntitlement: mocks.resolveTenantEntitlement,
    qualifyRecipients: mocks.qualifyRecipients,
    recordRun: mocks.recordRun,
    recordRunOutcome: mocks.recordRunOutcome,
    setSchedulePaused: mocks.setSchedulePaused,
    settleDispatch: mocks.settleDispatch,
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
  vi.mocked(renderIsolatedHtmlToPdf).mockReset();
  mocks.findScheduleRow.mockResolvedValue(scheduleRow());
  mocks.qualifyRecipients.mockResolvedValue(qualified());
  mocks.sendEmail.mockResolvedValue({ success: true } as never);
  mocks.resolveEmailNotificationGate.mockResolvedValue({ subtypeId: 7, blocked: null } as never);
  mocks.resolveRecipientEmailNotificationBlock.mockResolvedValue(null as never);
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
  it('neutralizes report text before creating the CSV attachment', async () => {
    const labels = ['=', '+', '-', '@', '\t', '\r'].map(prefix => `${prefix}Status, "North"`);
    mocks.findReportRunner.mockReturnValue({
      reportId: 'ticket-workload',
      run: async () => ({
        ok: true,
        document: {
          ...DOCUMENT,
          tables: [{ ...DOCUMENT.tables[0], rows: labels.map(label => [label, -5]) }],
        },
      }),
    });
    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
    const sent = mocks.sendEmail.mock.calls[0][0] as Record<string, any>;
    const rows = parseCSV(sent.attachments[0].content.toString('utf8')) as string[][];
    expect(rows.slice(-labels.length)).toEqual(labels.map(label => [`'${label}`, '-5']));
  });

  it('runs the report as the owner and attaches its CSV', async () => {
    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary).toMatchObject({ scheduleId: SCHEDULE_ID, sent: 1, skipped: 0, paused: null, error: null });
    // The report is executed inside the owner identity override, which is what
    // makes the withAuth actions resolve the owner as their caller.
    expect(mocks.runWithApiKeyUser).toHaveBeenCalledWith(OWNER, expect.any(Function));

    const sent = mocks.sendEmail.mock.calls[0][0] as Record<string, any>;
    expect(sent.to).toBe('reader@example.test');
    expect(sent.mailClass).toBe('general');
    expect(sent.rateLimitBehavior).toBe('fail');
    expect(sent.templateProcessor.templateName).toBe('scheduled-report');
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0].filename).toBe('Weekly-workload-2026-03-11.csv');
    expect(sent.attachments[0].contentType).toBe('text/csv; charset=utf-8');
    // A Buffer, never the raw string: the Resend provider base64-encodes
    // attachment content with `content.toString('base64')`, a no-op on a string
    // that would hand the provider undecodable CSV text.
    expect(Buffer.isBuffer(sent.attachments[0].content)).toBe(true);
    // The real renderer, so the content is the report's own data.
    const csv = (sent.attachments[0].content as Buffer).toString('utf8');
    // Same BOM as the hub's download, so Excel reads accented names.
    expect([...(sent.attachments[0].content as Buffer).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(csv).toContain('Ticket Workload');
    expect(csv).toContain('Created');
    expect(csv).toContain('New,5');
    // An internal recipient gets the live-report link.
    expect(sent.templateData.reportLink).toBe('https://app.example.test/msp/reports/ticket-workload?from=2026-03-02&to=2026-03-08&timeZone=UTC');
    expect(sent.templateData.reportTitle).toBe('Ticket Workload');
    // Attributed to the notification subtype, so the send is accounted for in
    // email_sending_logs like every other notification.
    expect(sent.notificationSubtypeId).toBe(7);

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
    vi.mocked(renderIsolatedHtmlToPdf).mockResolvedValueOnce(Buffer.from('%PDF-1.7 fake'));
    mocks.findScheduleRow.mockResolvedValue(scheduleRow({ formats: { pdf: true, csv: true } }));

    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    const sent = mocks.sendEmail.mock.calls[0][0] as Record<string, any>;
    expect(sent.attachments.map((attachment: any) => attachment.contentType)).toEqual([
      'text/csv; charset=utf-8',
      'application/pdf',
    ]);
    // The HTML handed to the renderer is the document's own.
    expect(renderIsolatedHtmlToPdf).toHaveBeenCalledWith(
      expect.objectContaining({ getBrowser: mocks.getBrowser }),
      expect.stringContaining('Open by status'),
      expect.objectContaining({ format: 'A4' }),
    );
    expect(sent.attachments[1].filename).toBe('Weekly-workload-2026-03-11.pdf');
  });

  it('uses the resolved canonical host and tenant company in the email', async () => {
    vi.stubEnv('APP_URL', undefined);
    mocks.resolveTenantAppBase.mockResolvedValue({ source: 'canonical', baseUrl: 'https://public.example.test' });
    try {
      await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
      expect(mocks.sendEmail.mock.calls[0][0].templateData).toMatchObject({
        companyName: 'Northwind', reportLink: expect.stringMatching(/^https:\/\/public\.example\.test\/msp\/reports\//),
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('prefers the tenant vanity host for the deep link when one is active', async () => {
    mocks.resolveTenantAppBase.mockResolvedValue({
      source: 'vanity',
      baseUrl: 'https://portal.acme.test',
    } as never);

    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    const sent = mocks.sendEmail.mock.calls[0][0] as Record<string, any>;
    expect(sent.templateData.reportLink).toBe('https://portal.acme.test/msp/reports/ticket-workload?from=2026-03-02&to=2026-03-08&timeZone=UTC');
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
  /**
   * Each refusal reason, the pause it causes, and the copy the schedule records.
   * The recorded message is the refusal's CATALOGUE entry, not the rule's
   * English detail: `last_error` is read on a translated screen.
   */
  const cases: Array<[string, string, string]> = [
    ['not_internal', 'owner_lost_permission', 'internal users only'],
    ['inactive', 'owner_inactive', 'That user is deactivated.'],
    ['missing_permission', 'owner_lost_permission', 'not allowed to read this report'],
    ['tier_not_included', 'tier_not_included', 'not included in the workspace plan'],
    ['product_not_included', 'product_not_included', 'not part of the workspace product'],
    ['profiles_required', 'owner_lost_client_access', 'requires two active billing profiles'],
    ['client_not_in_scope', 'owner_lost_client_access', 'outside their client scope'],
    ['client_narrowed_user', 'owner_lost_client_access', 'covers the whole workspace'],
  ];

  for (const [reason, pausedReason, detail] of cases) {
    it(`pauses with ${pausedReason} when the owner is refused for ${reason}`, async () => {
      mocks.checkScheduledReportAccess.mockResolvedValue({
        ok: false,
        reason,
        detail: 'the rule’s own English detail, which must NOT be what is recorded',
      } as never);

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
    expect(summary.error).toContain('not allowed to read this report');
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('prefers the refusing action’s own catalogue key over its English message', async () => {
    // The report actions attach a messageKey to their refusals; recording the
    // key's copy is what puts the reason in the workspace's language.
    mocks.findReportRunner.mockReturnValue({
      reportId: 'ticket-workload',
      run: vi.fn(async () => ({
        ok: false,
        reason: 'The custom date range starts after today, so there is nothing to report yet.',
        messageKey: 'msp/reports:errors.report.range.startsInFuture',
      })),
    });

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary.paused).toBe('owner_refused_mid_run');
    const translated = mocks.getServerTranslation.mock.results.length;
    expect(translated).toBeGreaterThan(0);
    // The stub translator echoes defaultValue, so the key's fallback shows up.
    expect(summary.error).toContain('starts after today');
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('resolves the report window on the tenant calendar', async () => {
    // The report action re-clamps a custom window against the owner's own
    // effective zone; resolving it anywhere else refuses a month-to-date
    // schedule outright on the 1st and shortens every other window by a day.
    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(mocks.resolveEffectiveTimeZone).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
    );
  });
});

describe('recipients re-validated at send time', () => {
  it('skips a recipient who no longer qualifies and records why', async () => {
    mocks.qualifyRecipients.mockResolvedValue(
      qualified({
        refused: [
          {
            kind: 'user',
            id: 'u-2',
            code: 'missing_permission',
            reason: 'Missing the reports:read permission',
          },
        ],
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
            // The code travels with the row so the list can translate the skip.
            reasonCode: 'missing_permission',
          },
        ]),
      }),
    );
  });

  it('checks the original contact address and records a replacement as a skip', async () => {
    const recipients = { userIds: [], contactIds: ['c-1'], contactEmails: { 'c-1': 'alice@client-a.test' } };
    mocks.findScheduleRow.mockResolvedValue(scheduleRow({ recipients: JSON.stringify(recipients) }));
    mocks.qualifyRecipients.mockResolvedValue(qualified({
      users: [], refused: [{ kind: 'contact', id: 'c-1', code: 'contact_email_changed', reason: 'Address changed' }],
    }));
    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
    expect(mocks.qualifyRecipients).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(recipients));
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.recordRun).toHaveBeenCalledWith(expect.anything(), TENANT, expect.objectContaining({
      recipientResults: [expect.objectContaining({ status: 'skipped', reasonCode: 'contact_email_changed' })],
    }));
  });

  it('records a contact moved to another client as a skip', async () => {
    mocks.qualifyRecipients.mockResolvedValue(
      qualified({
        users: [],
        refused: [
          {
            kind: 'contact',
            id: 'c-1',
            code: 'contact_other_client',
            reason: 'The contact belongs to a different client than the report',
          },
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
            reasonCode: 'contact_other_client',
          },
        ],
      }),
    );
  });
});

describe('the notification switches', () => {
  it('skips a recipient who turned this subtype off, and still mails the others', async () => {
    mocks.qualifyRecipients.mockResolvedValue(
      qualified({
        users: [
          { userId: 'u-1', email: 'reader@example.test', name: 'Reader One', locale: null },
          { userId: 'u-2', email: 'quiet@example.test', name: 'Quiet Two', locale: null },
        ],
      }),
    );
    mocks.resolveRecipientEmailNotificationBlock.mockImplementation(
      async (_knex: unknown, _tenant: string, _gate: unknown, recipient: { userId?: string }) =>
        (recipient.userId === 'u-2' ? 'opted_out' : null) as never,
    );

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    // An opt-out is a skip, not a failure: the schedule itself is healthy.
    expect(summary).toMatchObject({ sent: 1, skipped: 1, error: null, paused: null });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect((mocks.sendEmail.mock.calls[0][0] as Record<string, any>).to).toBe('reader@example.test');
    expect(mocks.recordRun).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({
        recipientResults: expect.arrayContaining([
          expect.objectContaining({
            id: 'u-2',
            status: 'skipped',
            reasonCode: 'notification_opted_out',
          }),
        ]),
      }),
    );
  });

  it('sends nothing when an administrator disabled the category', async () => {
    mocks.resolveEmailNotificationGate.mockResolvedValue({ subtypeId: 7, blocked: 'category_disabled' } as never);
    mocks.findScheduleRow.mockResolvedValue(scheduleRow({ formats: { pdf: true, csv: true } }));

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(mocks.sendEmail).not.toHaveBeenCalled();
    // Answered before anything is rendered: no PDF is produced for a mail that
    // cannot go out.
    expect(renderIsolatedHtmlToPdf).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ sent: 0, skipped: 1 });
    expect(mocks.recordRun).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({
        recipientResults: [
          expect.objectContaining({ id: 'u-1', status: 'skipped', reasonCode: 'notification_disabled' }),
        ],
      }),
    );
    // An administrator switch is not a broken schedule, so nothing pauses.
    expect(mocks.setSchedulePaused).not.toHaveBeenCalled();
  });

  it('asks the gate about a contact as a contact, not as a user', async () => {
    mocks.qualifyRecipients.mockResolvedValue(
      qualified({
        users: [],
        contacts: [{ contactId: 'c-1', email: 'alice@client-a.test', name: 'Alice A', clientId: 'client-a' }],
      }),
    );

    await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(mocks.resolveRecipientEmailNotificationBlock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ subtypeId: 7 }),
      { contactId: 'c-1' },
    );
    expect((mocks.sendEmail.mock.calls[0][0] as Record<string, any>).contactId).toBe('c-1');
  });
});

describe('failure handling', () => {
  it('records a delivery failure on the schedule and does not throw', async () => {
    mocks.sendEmail.mockResolvedValue({ success: false, error: 'SMTP 550' } as never);

    const summary = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });

    expect(summary.error).toContain('could not be delivered');
    expect(mocks.recordRunOutcome).toHaveBeenCalledWith(expect.anything(), TENANT, SCHEDULE_ID, {
      ranAt: expect.any(Date),
      error: expect.stringContaining('scheduledReports.runError.deliveryFailed'),
      settlesDispatch: true,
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

    expect(summary.error).toContain('could not be delivered');
    expect(mocks.recordRun).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ status: 'failed', error: expect.stringContaining('scheduledReports.runError.executionFailed') }),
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

it('links monthly delivery to the report and exact resolved month', async () => {
  mocks.findScheduleRow.mockResolvedValue(scheduleRow({
    report_id: 'deferred-revenue', parameters: { rangeToken: 'previousMonth', filters: {} },
  }));
  await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
  expect((mocks.sendEmail.mock.calls[0][0] as any).templateData.reportLink)
    .toBe('https://app.example.test/msp/reports/deferred-revenue?month=2026-02');
});

it('links life-to-date reports without a misleading date window', async () => {
  mocks.findScheduleRow.mockResolvedValue(scheduleRow({ report_id: 'project-hours', parameters: { filters: {} } }));
  await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
  expect((mocks.sendEmail.mock.calls[0][0] as any).templateData.reportLink)
    .toBe('https://app.example.test/msp/reports/project-hours');
});

it('pauses without sending when the action throws a permission refusal mid-run', async () => {
  mocks.findReportRunner.mockReturnValue({ reportId: 'ticket-workload', run: vi.fn(async () => {
    throw new Error('Permission denied: Cannot read reports');
  }) });
  const result = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
  expect(result.paused).toBe('owner_refused_mid_run');
  expect(mocks.sendEmail).not.toHaveBeenCalled();
  expect(mocks.recordRun).toHaveBeenCalledWith(expect.anything(), TENANT,
    expect.objectContaining({ status: 'failed' }));
});

it('skips a paused cadence job before execution but honors an intentional manual send', async () => {
  mocks.findScheduleRow.mockResolvedValue(scheduleRow({ is_paused: true, paused_reason: 'manual' }));
  expect(await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID, reason: 'schedule' }))
    .toMatchObject({ sent: 0, paused: 'manual' });
  expect(mocks.findReportRunner).not.toHaveBeenCalled();
  expect(mocks.recordRun).not.toHaveBeenCalled();
  expect(mocks.sendEmail).not.toHaveBeenCalled();
  // Deliberately unsent, so the dispatcher must not report it as lost.
  expect(mocks.settleDispatch).toHaveBeenCalledWith(expect.anything(), TENANT, SCHEDULE_ID);
  expect(await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID, reason: 'manual' }))
    .toMatchObject({ sent: 1 });
  expect(mocks.settleDispatch).toHaveBeenCalledTimes(1);
  expect(mocks.recordRunOutcome).toHaveBeenCalledWith(expect.anything(), TENANT, SCHEDULE_ID,
    expect.objectContaining({ settlesDispatch: false }));
});

it('records failure when the only attempted email fails and the other recipient opted out', async () => {
  mocks.qualifyRecipients.mockResolvedValue(qualified({ users: [
    { userId: 'u-1', email: 'one@example.test', name: 'One' },
    { userId: 'u-2', email: 'two@example.test', name: 'Two' },
  ] }));
  mocks.resolveRecipientEmailNotificationBlock.mockResolvedValueOnce('opted_out' as never).mockResolvedValueOnce(null);
  mocks.sendEmail.mockResolvedValue({ success: false, error: 'SMTP rejected' } as never);
  const result = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
  expect(result.sent).toBe(0);
  expect(result.error).toContain('could not be delivered');
  expect(mocks.recordRun).toHaveBeenCalledWith(expect.anything(), TENANT, expect.objectContaining({ status: 'failed' }));
  expect(mocks.recordRunOutcome).toHaveBeenCalledWith(expect.anything(), TENANT, SCHEDULE_ID,
    expect.objectContaining({ error: expect.stringContaining('deliveryFailed') }));
});

it('derives email title and window in the resolved template language, including tenant overrides', async () => {
  mocks.getServerTranslation.mockImplementation(async (locale: string) => ({
    t: (key: string, options?: Record<string, unknown>) => `${locale}:${key}:${options?.month ?? ''}`,
  }) as never);
  mocks.findScheduleRow.mockResolvedValue(scheduleRow({ report_id: 'deferred-revenue', parameters: { rangeToken: 'previousMonth', filters: {} } }));
  await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
  const options = mocks.sendEmail.mock.calls[0][0] as any;
  const values = await options.templateProcessor.derive('fr');
  expect(values.reportTitle).toBe('fr:reportsPage.reportCatalog.deferredRevenue.title:');
  expect(values.reportWindow).toBe('fr:scheduledReports.window.month:2026-02');
  expect(mocks.findReportRunner).toHaveBeenCalledTimes(1);
});

it('counts a run that reached somebody as a success and still records who it missed', async () => {
  mocks.qualifyRecipients.mockResolvedValue(qualified({ users: [
    { userId: 'u-1', email: 'one@example.test', name: 'One' },
    { userId: 'u-2', email: 'two@example.test', name: 'Two' },
  ] }));
  mocks.sendEmail.mockResolvedValueOnce({ success: true } as never)
    .mockResolvedValueOnce({ success: false, error: 'SMTP rejected' } as never);
  // At the threshold: a counted failure here would pause it for everyone.
  mocks.findScheduleRow.mockResolvedValue(scheduleRow({ consecutive_failures: 5 }));
  const result = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
  expect(result).toMatchObject({ sent: 1, skipped: 1, paused: null, error: null });
  expect(mocks.setSchedulePaused).not.toHaveBeenCalled();
  expect(mocks.recordRunOutcome).toHaveBeenCalledWith(expect.anything(), TENANT, SCHEDULE_ID,
    expect.objectContaining({ error: null }));
  expect(mocks.recordRun).toHaveBeenCalledWith(expect.anything(), TENANT, expect.objectContaining({
    status: 'succeeded', recipientResults: [
      expect.objectContaining({ status: 'sent' }),
      expect.objectContaining({ status: 'failed', email: 'two@example.test', reasonCode: 'send_failed' }),
    ],
  }));
});

it('does not mistake a queued response for actual delivery', async () => {
  mocks.sendEmail.mockResolvedValue({ success: true, queued: true } as never);
  const result = await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
  expect(result.sent).toBe(0);
  expect(result.error).toBeTruthy();
});

it.each([
  ['spend-by-billing-profile', { clientId: '11111111-1111-4111-8111-111111111111', filters: { compare: true } }],
  ['csat-analytics', { filters: { clientId: '33333333-3333-4333-8333-333333333333', technicianId: '11111111-1111-4111-8111-111111111111', templateId: '22222222-2222-4222-8222-222222222222' } }],
  ['inventory-ghost-usage', { filters: { boardIds: ['11111111-1111-4111-8111-111111111111'], categoryIds: ['22222222-2222-4222-8222-222222222222'] } }],
])('carries the scheduled context into the %s email link', async (reportId, context) => {
  mocks.findScheduleRow.mockResolvedValue(scheduleRow({ report_id: reportId, parameters: { rangeToken: 'last7Days', ...context } }));
  await reportScheduleSendHandler({ tenantId: TENANT, scheduleId: SCHEDULE_ID });
  const link = new URL((mocks.sendEmail.mock.calls[0][0] as any).templateData.reportLink);
  expect(JSON.parse(link.searchParams.get('context')!)).toEqual(context);
  expect(link.searchParams.get('from')).toBe('2026-03-04');
});
