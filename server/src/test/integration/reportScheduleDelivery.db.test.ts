/** Runs only against the workspace runner's migrated disposable DB and headless Chromium.
 * Report SQL, the runner, store, and PDF renderer are real. Authentication and
 * outbound transport are test boundaries: no external email is sent.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import puppeteer from 'puppeteer';
import { ISOLATED_RENDERER_BROWSER_ARGS } from '@alga-psa/core/rendering/isolatedRendering';
import { createWorkspaceTestDbConnection } from '../../../../packages/db/test-utils/workspaceConnection';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { createUser } from '../../../test-utils/testDataFactory';
import { seedDeferredRevenueFixtures } from '../../../../packages/reporting/src/actions/report-actions/deferred-revenue/deferredRevenueReportFixtures';
import { buildDeferredRevenueReport } from '../../../../packages/reporting/src/actions/report-actions/deferred-revenue/compose';

const state = vi.hoisted(() => ({ tenant: '', owner: '', db: null as any, browser: null as any,
  /** Use the real access rule and recipient qualification instead of admitting the owner. */
  realAccess: false,
  report: null as any, send: vi.fn(async (_options: any) => ({ success: true })) }));
vi.mock('@alga-psa/auth', () => ({
  runWithApiKeyUser: async (_owner: unknown, fn: () => unknown) => fn(),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getUserWithRoles: async (userId: string) => ({ user_id: userId, tenant: state.tenant, user_type: 'internal', is_inactive: false }),
  resolveEffectiveTimeZone: async () => 'UTC',
  localDateForInstant: () => ({ toString: () => '2026-03-01' }),
}));
vi.mock('server/src/lib/db', () => ({ runWithTenant: async (_tenant: string, fn: () => unknown) => fn() }));
vi.mock('server/src/lib/db/db', () => ({ getConnection: async () => state.db }));
vi.mock('@alga-psa/reporting/lib/schedulable/entitlement', () => ({ resolveTenantEntitlement: async () => ({ productCode: 'psa', tier: 'pro' }) }));
vi.mock('@alga-psa/reporting/lib/schedulable/reportAccess', async (original) => {
  const actual = await original<typeof import('@alga-psa/reporting/lib/schedulable/reportAccess')>();
  return {
    ...actual,
    checkScheduledReportAccess: async (...args: Parameters<typeof actual.checkScheduledReportAccess>) =>
      state.realAccess ? actual.checkScheduledReportAccess(...args) : { ok: true },
  };
});
vi.mock('@alga-psa/reporting/lib/schedulable/recipients', async (original) => {
  const actual = await original<typeof import('@alga-psa/reporting/lib/schedulable/recipients')>();
  return {
    ...actual,
    qualifyRecipients: async (...args: Parameters<typeof actual.qualifyRecipients>) =>
      state.realAccess ? actual.qualifyRecipients(...args) : {
        users: [{ userId: state.owner, email: 'reports-mc13@example.test', name: 'Report owner' }], contacts: [], refused: [],
      },
  };
});
vi.mock('@alga-psa/billing/actions/profitabilityReportActions', () => {
  const figures = { revenue: 100000, laborCost: 30000, materialCost: 0, margin: 70000, marginPct: 70, totalMinutes: 60 };
  return {
    getProfitabilitySummary: async () => ({ ...figures, currencyCode: 'USD', costRatesConfigured: true }),
    getClientProfitability: async () => [], getAgreementProfitability: async () => [], getTicketProfitability: async () => [],
  };
});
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

// Test order is shuffled: each test starts with no sent mail and the stubbed access rule.
beforeEach(() => {
  state.send.mockClear();
  state.realAccess = false;
});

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

it('sends a profitability file only to recipients allowed to see what is in it', async () => {
  const db = createWorkspaceTestDbConnection();
  const trx = await db.transaction();
  state.tenant = randomUUID(); state.db = trx; state.realAccess = true;
  try {
    await seedDeferredRevenueFixtures(trx, state.tenant);
    const addUser = async (email: string) => {
      const userId = await createUser(trx, state.tenant, { user_type: 'internal' });
      await trx('users').where({ tenant: state.tenant, user_id: userId }).update({ email });
      return userId;
    };
    state.owner = await addUser('owner@example.test');
    const open = await addUser('open@example.test');
    const restricted = await addUser('restricted@example.test');

    const actorUserId = state.owner;
    const bundle = await createAuthorizationBundle(trx, { tenant: state.tenant, name: 'Hidden margin', actorUserId });
    const revision = { tenant: state.tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId };
    await upsertBundleRule(trx, { ...revision, resourceType: 'billing', action: 'read', templateKey: 'own',
      constraintKey: 'hide_sensitive_fields', config: { redactedFields: ['margin'] } } as any);
    await publishBundleRevision(trx as any, revision);
    await createBundleAssignment(trx, { tenant: state.tenant, bundleId: bundle.bundleId, targetType: 'user',
      targetId: restricted, actorUserId });

    const scheduleId = await insertScheduleRow(trx, state.tenant, {
      reportId: 'profitability', name: 'Profitability delivery', parameters: { rangeToken: 'previousMonth', filters: {} },
      recurrence: { frequency: 'monthly', day: 1 }, sendTime: '08:00', formats: { pdf: false, csv: true },
      includeLink: false, recipients: { userIds: [open, restricted], contactIds: [] },
      ownerUserId: state.owner, createdBy: state.owner, nextRunAt: new Date('2026-04-01T08:00:00Z'), timeZone: 'UTC',
    });
    const result = await reportScheduleSendHandler({ tenantId: state.tenant, scheduleId, reason: 'manual' });

    expect(result).toMatchObject({ sent: 1, skipped: 1, error: null });
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state.send.mock.calls[0][0])).toContain('open@example.test');
    expect(JSON.stringify(state.send.mock.calls[0][0])).not.toContain('restricted@example.test');
  } finally {
    await trx.rollback();
    await db.destroy();
  }
}, 60_000);
