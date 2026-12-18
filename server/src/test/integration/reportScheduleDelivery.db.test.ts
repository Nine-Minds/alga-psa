/** Runs only against the workspace runner's migrated disposable DB and headless Chromium.
 * Report SQL, the runner, store, and PDF renderer are real. Authentication and
 * outbound transport are test boundaries: no external email is sent.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import puppeteer from 'puppeteer';
import { ISOLATED_RENDERER_BROWSER_ARGS } from '@alga-psa/core/rendering/isolatedRendering';
import { createWorkspaceTestDbConnection } from '../../../../packages/db/test-utils/workspaceConnection';
import { seedDeferredRevenueFixtures } from '../../../../packages/reporting/src/actions/report-actions/deferred-revenue/deferredRevenueReportFixtures';
import { buildDeferredRevenueReport } from '../../../../packages/reporting/src/actions/report-actions/deferred-revenue/compose';

const state = vi.hoisted(() => ({ tenant: '', owner: '', db: null as any, browser: null as any,
  report: null as any, send: vi.fn(async (_options: any) => ({ success: true })) }));
vi.mock('@alga-psa/auth', () => ({ runWithApiKeyUser: async (_owner: unknown, fn: () => unknown) => fn() }));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getUserWithRoles: async () => ({ user_id: state.owner, tenant: state.tenant, user_type: 'internal', is_inactive: false }),
  resolveEffectiveTimeZone: async () => 'UTC',
  localDateForInstant: () => ({ toString: () => '2026-03-01' }),
}));
vi.mock('server/src/lib/db', () => ({ runWithTenant: async (_tenant: string, fn: () => unknown) => fn() }));
vi.mock('server/src/lib/db/db', () => ({ getConnection: async () => state.db }));
vi.mock('@alga-psa/reporting/lib/schedulable/entitlement', () => ({ resolveTenantEntitlement: async () => ({ productCode: 'psa', tier: 'pro' }) }));
vi.mock('@alga-psa/reporting/lib/schedulable/reportAccess', () => ({ checkScheduledReportAccess: async () => ({ ok: true }), createReportAccessCaches: () => ({}) }));
vi.mock('@alga-psa/reporting/lib/schedulable/recipients', () => ({ qualifyRecipients: async () => ({
  users: [{ userId: state.owner, email: 'reports-mc13@example.test', name: 'Report owner' }], contacts: [], refused: [],
}) }));
vi.mock('@alga-psa/reporting/actions/helpdeskReportActions', () => ({}));
vi.mock('@alga-psa/reporting/actions/projectReportActions', () => ({}));
vi.mock('@alga-psa/reporting/actions/report-actions/getDeferredRevenueReport', () => ({ getDeferredRevenueReport: async ({ month }: { month: string }) => state.report(state.db, state.tenant, month) }));
vi.mock('@alga-psa/email', () => ({ TenantEmailService: { getInstance: () => ({ sendEmail: state.send }) } }));
vi.mock('@alga-psa/email/templateProcessors', () => ({ LanguageAwareTemplateProcessor: class {} }));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({ getTenantDefaultLocale: async () => 'en', resolveEmailLocale: async () => 'en' }));
vi.mock('@alga-psa/notifications/notifications/emailNotificationGate', () => ({
  resolveEmailNotificationGate: async () => ({ subtypeId: null, blocked: null }), resolveRecipientEmailNotificationBlock: async () => null,
}));
vi.mock('@alga-psa/tenancy/server', () => ({ resolveTenantAppBase: async () => ({ source: 'canonical', baseUrl: 'https://reports.example.test' }) }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({ getServerTranslation: async () => ({
  t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? '')),
}) }));
vi.mock('@alga-psa/billing/services/browserPoolService', () => ({ browserPoolService: {
  getBrowser: async () => state.browser, releaseBrowser: async () => undefined,
} }));

import { reportScheduleSendHandler } from '../../lib/jobs/handlers/reportScheduleSendHandler';
import { insertScheduleRow } from '../../../../packages/reporting/src/lib/schedulable/store';

it('emails seeded ledger amounts as CSV and a real PDF and persists its run outcome', async () => {
  const db = createWorkspaceTestDbConnection();
  const trx = await db.transaction();
  const profile = await mkdtemp(path.join(process.cwd(), '.report-pdf-mc13-'));
  state.tenant = randomUUID(); state.owner = randomUUID(); state.db = trx; state.report = buildDeferredRevenueReport;
  try {
    await seedDeferredRevenueFixtures(trx, state.tenant);
    state.browser = await puppeteer.launch({ userDataDir: profile, args: ISOLATED_RENDERER_BROWSER_ARGS });
    const scheduleId = await insertScheduleRow(trx, state.tenant, {
      reportId: 'deferred-revenue', name: 'Seeded delivery mc13', parameters: { rangeToken: 'previousMonth', filters: {} },
      recurrence: { frequency: 'monthly', day: 1 }, sendTime: '08:00', formats: { pdf: true, csv: true },
      includeLink: true, recipients: { userIds: [state.owner], contactIds: [] },
      ownerUserId: state.owner, createdBy: state.owner, nextRunAt: new Date('2026-04-01T08:00:00Z'), timeZone: 'UTC',
    });
    const result = await reportScheduleSendHandler({ tenantId: state.tenant, scheduleId, reason: 'manual' });
    expect(result).toMatchObject({ sent: 1, error: null });
    const attachments = state.send.mock.calls[0][0].attachments;
    const csv = attachments.find((attachment: any) => attachment.filename.endsWith('.csv')).content.toString('utf8');
    expect(csv).toContain('Acme Corp');
    expect(csv).toContain('$30.00'); // Seeded February closing prepaid credit balance.
    expect(csv).toContain('Globex');
    const pdf = attachments.find((attachment: any) => attachment.filename.endsWith('.pdf')).content;
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(1000);
    expect(await trx('report_schedule_runs').where({ tenant: state.tenant, schedule_id: scheduleId }).select('status'))
      .toEqual([{ status: 'succeeded' }]);
    expect((await trx('report_schedules').where({ tenant: state.tenant, schedule_id: scheduleId }).first()).last_error).toBeNull();
  } finally {
    await state.browser?.close();
    await trx.rollback();
    await db.destroy();
    await rm(profile, { recursive: true, force: true });
  }
}, 60_000);
