import logger from '@alga-psa/core/logger';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { getUserWithRoles, localDateForInstant, resolveEffectiveTimeZone } from '@alga-psa/db';
import { TenantEmailService } from '@alga-psa/email';
import { LanguageAwareTemplateProcessor } from '@alga-psa/email/templateProcessors';
import { getTenantDefaultLocale, resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { resolveTenantAppBase } from '@alga-psa/tenancy/server';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  findSchedulableReport,
  findScheduleRow,
  MAX_CONSECUTIVE_FAILURES,
  qualifyRecipients,
  recordRun,
  recordRunOutcome,
  renderReportCsv,
  renderReportHtml,
  resolveTenantEntitlement,
  setSchedulePaused,
  checkScheduledReportAccess,
  type PausedReason,
  type RecipientResult,
  type ReportDocument,
  type ScheduleFormats,
  type ScheduleParameters,
} from '@alga-psa/reporting/lib/schedulable';
import { monthOfRelativeRange, resolveRelativeRange } from '@alga-psa/reporting/actions/relativeRange';
import { findReportRunner } from '@alga-psa/reporting/lib/schedulable/runtime';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { runWithTenant } from 'server/src/lib/db';
import { getConnection } from 'server/src/lib/db/db';

export interface ReportScheduleSendJobData extends Record<string, unknown> {
  tenantId: string;
  scheduleId: string;
  /** 'schedule' for a cadence tick, 'manual' for "send now". */
  reason?: string;
}

export interface ReportScheduleSendSummary {
  scheduleId: string;
  sent: number;
  skipped: number;
  paused: PausedReason | null;
  error: string | null;
}

/** The i18n namespace the report labels and the email copy both live in. */
const REPORTS_NAMESPACE = 'msp/reports';

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

/** The access refusal reasons, mapped onto the reason a schedule pauses with. */
function pausedReasonFor(reason: string): PausedReason {
  switch (reason) {
    case 'inactive':
      return 'owner_inactive';
    case 'missing_permission':
      return 'owner_lost_permission';
    case 'product_not_included':
      return 'product_not_included';
    case 'tier_not_included':
      return 'tier_not_included';
    case 'client_not_in_scope':
    case 'client_narrowed_user':
      return 'owner_lost_client_access';
    default:
      return 'owner_missing';
  }
}

async function renderPdf(html: string): Promise<Buffer> {
  const [{ browserPoolService }, { configureIsolatedPage, prepareHtmlForIsolatedRendering }] = await Promise.all([
    import('@alga-psa/billing/services/browserPoolService'),
    import('@alga-psa/core/rendering/isolatedRendering'),
  ]);
  const isolatedHtml = await prepareHtmlForIsolatedRendering(html);
  const browser = await browserPoolService.getBrowser();
  let context: Awaited<ReturnType<typeof browser.createBrowserContext>> | null = null;
  let page: Awaited<ReturnType<NonNullable<typeof context>['newPage']>> | null = null;
  try {
    // A fresh context per render: pooled browsers must never carry a document's
    // cookies, cache or storage from one tenant's report into another's.
    context = await browser.createBrowserContext();
    page = await context.newPage();
    await configureIsolatedPage(page);
    await page.setContent(isolatedHtml, { waitUntil: 'load' });
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' },
    });
    return Buffer.from(pdf);
  } finally {
    if (page) await page.close().catch(() => undefined);
    if (context) await context.close().catch(() => undefined);
    await browserPoolService.releaseBrowser(browser).catch(() => undefined);
  }
}

function attachmentBaseName(name: string, stamp: string): string {
  const safe = name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'report';
  return `${safe}-${stamp}`;
}

/**
 * Emails one scheduled report.
 *
 * Order matters and is deliberate:
 *   1. the OWNER's access is re-checked in full — deactivated, stripped of the
 *      permission, downgraded tier, lost client scope each pause the schedule
 *      with their own reason and record a failed run saying so;
 *   2. the report runs inside `runWithApiKeyUser(owner)`, so the very same
 *      `withAuth` action the hub calls resolves the owner as its caller and
 *      applies their permissions and client narrowing;
 *   3. a mid-run refusal sends NOTHING — half a report mailed out is worse than
 *      a paused schedule that says why;
 *   4. every recipient is re-qualified at send time and SKIPPED (not fatal) if
 *      they no longer qualify, with the reason recorded on the run.
 *
 * Nothing rendered is persisted: the PDF and CSV exist as buffers for the
 * length of the send and are then dropped.
 */
export async function reportScheduleSendHandler(
  data: ReportScheduleSendJobData,
): Promise<ReportScheduleSendSummary> {
  if (!data.tenantId) throw new Error('Tenant ID is required to send a scheduled report');
  if (!data.scheduleId) throw new Error('Schedule ID is required to send a scheduled report');

  return runWithTenant(data.tenantId, async () => {
    const tenant = data.tenantId;
    const knex = await getConnection(tenant);
    const startedAt = new Date();
    const recipientResults: RecipientResult[] = [];

    const row = await findScheduleRow(knex, tenant, data.scheduleId);
    if (!row) {
      logger.warn('[reportScheduleSend] Schedule no longer exists', { tenant, scheduleId: data.scheduleId });
      return { scheduleId: data.scheduleId, sent: 0, skipped: 0, paused: null, error: null };
    }

    const formats = parseJson<ScheduleFormats>(row.formats, { pdf: true, csv: false });

    /** Record the run, bump the failure counters, and pause when told to. */
    const finish = async (
      outcome: { error: string | null; pause?: PausedReason | null },
    ): Promise<ReportScheduleSendSummary> => {
      await recordRun(knex, tenant, {
        scheduleId: row.schedule_id,
        startedAt,
        status: outcome.error ? 'failed' : 'succeeded',
        error: outcome.error,
        recipientResults,
        formats,
      });
      await recordRunOutcome(knex, tenant, row.schedule_id, { ranAt: startedAt, error: outcome.error });

      let paused = outcome.pause ?? null;
      if (paused) {
        await setSchedulePaused(knex, tenant, row.schedule_id, { isPaused: true, reason: paused });
      } else if (outcome.error) {
        // A schedule that keeps failing stops asking: the job runner never
        // retries this handler (it swallows its own error), so the only thing
        // that would repeat forever is the cadence itself.
        const refreshed = await findScheduleRow(knex, tenant, row.schedule_id);
        if ((refreshed?.consecutive_failures ?? 0) >= MAX_CONSECUTIVE_FAILURES) {
          paused = 'too_many_failures';
          await setSchedulePaused(knex, tenant, row.schedule_id, { isPaused: true, reason: paused });
        }
      }

      return {
        scheduleId: row.schedule_id,
        sent: recipientResults.filter((result) => result.status === 'sent').length,
        skipped: recipientResults.filter((result) => result.status !== 'sent').length,
        paused,
        error: outcome.error,
      };
    };

    try {
      const report = findSchedulableReport(row.report_id);
      if (!report) {
        return await finish({ error: `Unknown report "${row.report_id}"`, pause: 'manual' });
      }

      const parameters = parseJson<ScheduleParameters>(row.parameters, { filters: {} });
      const clientId = parameters.clientId ?? null;

      const owner = (await getUserWithRoles(row.owner_user_id, tenant)) as IUserWithRoles | null;
      if (!owner) {
        return await finish({ error: 'The schedule owner no longer exists', pause: 'owner_missing' });
      }

      const entitlement = await resolveTenantEntitlement(knex, tenant);
      const ownerAccess = await checkScheduledReportAccess(knex, {
        tenant,
        user: owner,
        report,
        clientId,
        entitlement,
      });
      if (!ownerAccess.ok) {
        return await finish({
          error: `The schedule owner can no longer run this report: ${ownerAccess.detail}`,
          pause: pausedReasonFor(ownerAccess.reason),
        });
      }

      const timeZone = await resolveEffectiveTimeZone(knex, tenant);
      const today = localDateForInstant(startedAt, timeZone).toString();
      const range = parameters.rangeToken ? resolveRelativeRange(parameters.rangeToken, today) : null;
      const month =
        report.monthly && parameters.rangeToken ? monthOfRelativeRange(parameters.rangeToken, today) : null;

      const runner = findReportRunner(row.report_id);
      if (!runner) {
        return await finish({ error: `No runner for report "${row.report_id}"`, pause: 'manual' });
      }

      // Attachments are written in the tenant's default internal language: one
      // document is rendered and attached to every recipient's mail, so it
      // cannot be in each of their languages at once. The email body around it
      // IS per-recipient.
      const documentLocale = await getTenantDefaultLocale(tenant, 'internal');
      const { t } = await getServerTranslation(documentLocale as never, REPORTS_NAMESPACE);

      const run = await runWithApiKeyUser(owner, () =>
        runner.run({ range, month, clientId, filters: parameters.filters ?? {}, t }),
      );
      if (!run.ok) {
        // The report itself refused under the owner's access (permission,
        // client scope). Nothing is sent: a partial report is not a report.
        return await finish({
          error: `The report refused to run for its owner: ${run.reason}`,
          pause: 'owner_refused_mid_run',
        });
      }

      const document: ReportDocument = run.document;
      const stored = parseJson<{ userIds: string[]; contactIds: string[] }>(row.recipients, {
        userIds: [],
        contactIds: [],
      });
      const qualified = await qualifyRecipients(knex, {
        tenant,
        report,
        clientId,
        entitlement,
        userIds: stored.userIds,
        contactIds: stored.contactIds,
      });
      for (const refusal of qualified.refused) {
        recipientResults.push({
          kind: refusal.kind,
          id: refusal.id,
          email: null,
          status: 'skipped',
          reason: refusal.reason,
        });
      }

      if (qualified.users.length === 0 && qualified.contacts.length === 0) {
        return await finish({ error: 'No recipient of this schedule still qualifies to receive it' });
      }

      const stamp = today;
      const baseName = attachmentBaseName(row.name, stamp);
      const attachments: Array<{ filename: string; content: Buffer | string; contentType: string }> = [];
      if (formats.csv) {
        attachments.push({
          filename: `${baseName}.csv`,
          content: renderReportCsv(document),
          contentType: 'text/csv; charset=utf-8',
        });
      }
      if (formats.pdf) {
        attachments.push({
          filename: `${baseName}.pdf`,
          content: await renderPdf(renderReportHtml(document)),
          contentType: 'application/pdf',
        });
      }

      // The live-report link is an MSP surface. Client contacts never get one.
      const mspBase = await resolveTenantAppBase(tenant, 'msp', { knex });
      const canonicalBase = String(process.env.APP_URL ?? process.env.NEXTAUTH_URL ?? '').replace(/\/$/, '');
      const baseUrl = mspBase.source === 'vanity' ? mspBase.baseUrl : canonicalBase;
      const reportLink = row.include_link ? `${baseUrl}/msp/reports` : '';

      const emailService = TenantEmailService.getInstance(tenant);
      const sendTo = [
        ...qualified.users.map((recipient) => ({
          kind: 'user' as const,
          id: recipient.userId,
          email: recipient.email!,
          name: recipient.name,
          internal: true,
        })),
        ...qualified.contacts.map((recipient) => ({
          kind: 'contact' as const,
          id: recipient.contactId,
          email: recipient.email!,
          name: recipient.name,
          internal: false,
        })),
      ];

      for (const recipient of sendTo) {
        try {
          const locale = await resolveEmailLocale(tenant, {
            email: recipient.email,
            ...(recipient.kind === 'user' ? { userId: recipient.id } : {}),
            ...(recipient.kind === 'contact' && clientId ? { clientId } : {}),
          });
          const result = await emailService.sendEmail({
            tenantId: tenant,
            to: recipient.email,
            mailClass: 'general',
            locale,
            attachments,
            templateProcessor: new LanguageAwareTemplateProcessor(knex, 'scheduled-report', () => ({})),
            templateData: {
              recipientName: recipient.name,
              scheduleName: row.name,
              reportTitle: document.title,
              reportWindow: document.subtitle,
              // An empty string renders the template's link block away, so a
              // contact's mail carries no MSP deep link at all.
              reportLink: recipient.internal ? reportLink : '',
              currentYear: new Date().getFullYear(),
            },
          });
          recipientResults.push({
            kind: recipient.kind,
            id: recipient.id,
            email: recipient.email,
            status: result.success ? 'sent' : 'failed',
            reason: result.success ? null : result.error ?? 'The provider rejected the message',
          });
        } catch (error) {
          recipientResults.push({
            kind: recipient.kind,
            id: recipient.id,
            email: recipient.email,
            status: 'failed',
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const failed = recipientResults.filter((result) => result.status === 'failed');
      return await finish({
        error: failed.length === sendTo.length ? `Delivery failed: ${failed[0]?.reason ?? 'unknown'}` : null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('[reportScheduleSend] Scheduled report send failed', {
        tenant,
        scheduleId: data.scheduleId,
        error: message,
      });
      // Swallowed on purpose: the failure is recorded on the schedule and the
      // run, and the next occurrence will try again. Rethrowing would hand the
      // job runner a retry loop over an error that is usually permanent.
      return await finish({ error: message });
    }
  });
}
