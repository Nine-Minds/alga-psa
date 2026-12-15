import type { BrowserContext, Page } from 'puppeteer';
import logger from '@alga-psa/core/logger';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { getUserWithRoles, localDateForInstant, resolveEffectiveTimeZone } from '@alga-psa/db';
import { TenantEmailService } from '@alga-psa/email';
import { LanguageAwareTemplateProcessor } from '@alga-psa/email/templateProcessors';
import { getTenantDefaultLocale, resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import {
  resolveEmailNotificationGate,
  resolveRecipientEmailNotificationBlock,
  type EmailNotificationBlock,
} from '@alga-psa/notifications/notifications/emailNotificationGate';
import { resolveTenantAppBase } from '@alga-psa/tenancy/server';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  checkScheduledReportAccess,
  createReportAccessCaches,
  findSchedulableReport,
  findScheduleRow,
  MAX_CONSECUTIVE_FAILURES,
  qualifyRecipients,
  recordRun,
  recordRunOutcome,
  renderReportCsv,
  renderReportHtml,
  REPORT_ACCESS_REFUSAL_LABELS,
  resolveTenantEntitlement,
  setSchedulePaused,
  type PausedReason,
  type RecipientRefusalCode,
  type RecipientResult,
  type ReportDocument,
  type ScheduleFormats,
  type ScheduleParameters,
} from '@alga-psa/reporting/lib/schedulable';
import { monthOfRelativeRange, resolveRelativeRange } from '@alga-psa/reporting/actions/relativeRange';
import { reportingActionErrorFrom } from '@alga-psa/reporting/actions/report-actions/reportingActionErrors';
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

/**
 * The notification subtype this mail belongs to — the same name the template's
 * seeding migration registers, which is what the profile screen switches.
 */
const NOTIFICATION_SUBTYPE_NAME = 'Scheduled Report Delivery';

/** A refused notification switch, as the code recorded against the recipient. */
function refusalCodeForBlock(block: EmailNotificationBlock): RecipientRefusalCode {
  return block === 'opted_out' ? 'notification_opted_out' : 'notification_disabled';
}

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
  let context: BrowserContext | null = null;
  let page: Page | null = null;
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
 *      they no longer qualify, with the reason recorded on the run — including
 *      the notification switches, so a subtype someone turned off on their
 *      profile really does stop arriving.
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

    // The attachment and everything recorded on the run are written in the
    // tenant's default internal language: one document is rendered and attached
    // to every recipient's mail, so it cannot be in each of their languages at
    // once, and `last_error` is read on a schedule, not per viewer. The email
    // body around the attachment IS per-recipient.
    const documentLocale = await getTenantDefaultLocale(tenant, 'internal');
    const { t } = await getServerTranslation(documentLocale as never, REPORTS_NAMESPACE);
    /** A recorded message, in the workspace's own language rather than English. */
    const say = (key: string, defaultValue: string, params: Record<string, string | number> = {}) =>
      t(key, { defaultValue, ...params });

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
        return await finish({
          error: say('scheduledReports.runError.unknownReport', 'This schedule names a report that no longer exists ({{reportId}}).', { reportId: row.report_id }),
          pause: 'report_missing',
        });
      }

      const parameters = parseJson<ScheduleParameters>(row.parameters, { filters: {} });
      const clientId = parameters.clientId ?? null;

      const owner = (await getUserWithRoles(row.owner_user_id, tenant)) as IUserWithRoles | null;
      if (!owner) {
        return await finish({
          error: say('scheduledReports.runError.ownerMissing', 'The owner of this schedule no longer exists.'),
          pause: 'owner_missing',
        });
      }

      const entitlement = await resolveTenantEntitlement(knex, tenant);
      // One cache for this send: the owner and every recipient are asked the
      // same tenant-level questions.
      const caches = createReportAccessCaches();
      const ownerAccess = await checkScheduledReportAccess(knex, {
        tenant,
        user: owner,
        report,
        clientId,
        entitlement,
        caches,
      });
      if (!ownerAccess.ok) {
        const detail = REPORT_ACCESS_REFUSAL_LABELS[ownerAccess.reason];
        return await finish({
          error: say(
            'scheduledReports.runError.ownerAccess',
            'The schedule owner can no longer run this report: {{reason}}',
            { reason: say(detail.key, detail.defaultValue) },
          ),
          pause: pausedReasonFor(ownerAccess.reason),
        });
      }

      // The window is resolved in the OWNER's effective zone — their own
      // setting, falling back to the workspace's — because the report action
      // re-clamps a custom window against exactly that zone. Resolving it in the
      // workspace zone instead makes a month-to-date schedule refuse outright on
      // the 1st for an owner whose day has not turned yet, and silently shortens
      // every other window by a day while the PDF still prints the longer one.
      // The cadence (which day, what time) stays on the workspace clock.
      const timeZone = await resolveEffectiveTimeZone(knex, tenant, row.owner_user_id);
      const today = localDateForInstant(startedAt, timeZone).toString();
      const range = parameters.rangeToken ? resolveRelativeRange(parameters.rangeToken, today) : null;
      const month =
        report.monthly && parameters.rangeToken ? monthOfRelativeRange(parameters.rangeToken, today) : null;

      const runner = findReportRunner(row.report_id);
      if (!runner) {
        return await finish({
          error: say('scheduledReports.runError.noRunner', 'This report cannot be rendered for email yet ({{reportId}}).', { reportId: row.report_id }),
          pause: 'report_missing',
        });
      }

      let run;
      try {
        run = await runWithApiKeyUser(owner, () =>
          runner.run({ range, month, clientId, filters: parameters.filters ?? {}, t, locale: documentLocale }),
        );
      } catch (error) {
        const refusal = reportingActionErrorFrom(error);
        if (!refusal) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        return await finish({
          error: say('scheduledReports.runError.reportRefused', 'The report refused to run for its owner: {{reason}}', {
            reason: refusal.messageKey
              ? t(refusal.messageKey, { defaultValue: detail, ...refusal.messageParams }) : detail,
          }),
          pause: 'owner_refused_mid_run',
        });
      }
      if (!run.ok) {
        // The report itself refused under the owner's access (permission, client
        // scope, a window it will not accept). Nothing is sent: a partial report
        // is not a report. The action's own catalogue key is preferred over its
        // English message so the reason reads in the workspace's language.
        return await finish({
          error: say(
            'scheduledReports.runError.reportRefused',
            'The report refused to run for its owner: {{reason}}',
            { reason: run.messageKey ? say(run.messageKey, run.reason, run.messageParams) : run.reason },
          ),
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
        caches,
        dataOwnerId: owner.user_id,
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
          // The code travels with the row so the list names the skip in the
          // viewer's language rather than echoing this English detail.
          reasonCode: refusal.code,
        });
      }

      if (qualified.users.length === 0 && qualified.contacts.length === 0) {
        return await finish({
          error: say('scheduledReports.runError.noRecipients', 'No recipient of this schedule still qualifies to receive it.'),
        });
      }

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

      // The notification switches this mail answers to: the workspace's own,
      // its category's, the subtype's, and each recipient's personal one on
      // their profile screen. Resolved once; only the personal half is per
      // recipient, and an administrator switch is answered before anything is
      // rendered for a mail that cannot go out.
      const notificationGate = await resolveEmailNotificationGate(knex, tenant, NOTIFICATION_SUBTYPE_NAME);
      if (notificationGate.blocked) {
        const code = refusalCodeForBlock(notificationGate.blocked);
        for (const recipient of sendTo) {
          recipientResults.push({
            kind: recipient.kind,
            id: recipient.id,
            email: recipient.email,
            status: 'skipped',
            reason: `Notification switch refused: ${notificationGate.blocked}`,
            reasonCode: code,
          });
        }
        // Not a failed run: the schedule is fine, an administrator turned these
        // emails off. The run says so for every recipient.
        return await finish({ error: null });
      }

      const stamp = today;
      const baseName = attachmentBaseName(row.name, stamp);
      const attachments: Array<{ filename: string; content: Buffer; contentType: string }> = [];
      if (formats.csv) {
        attachments.push({
          filename: `${baseName}.csv`,
          // A Buffer, not the string: the Resend provider base64-encodes
          // attachment content with `content.toString('base64')`, which is a
          // no-op on a string and would hand Resend raw CSV in a field it
          // decodes. Every provider reads a Buffer correctly.
          content: Buffer.from(renderReportCsv(document), 'utf8'),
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
      const windowQuery = new URLSearchParams();
      if (month) windowQuery.set('month', month);
      else if (range) {
        windowQuery.set('from', range.from);
        windowQuery.set('to', range.to);
      }
      const query = windowQuery.toString();
      const reportLink = row.include_link
        ? `${baseUrl}/msp/reports/${encodeURIComponent(report.reportId)}${query ? `?${query}` : ''}`
        : '';

      const emailService = TenantEmailService.getInstance(tenant);

      for (const recipient of sendTo) {
        try {
          const block = await resolveRecipientEmailNotificationBlock(knex, tenant, notificationGate, {
            ...(recipient.kind === 'user' ? { userId: recipient.id } : { contactId: recipient.id }),
          });
          if (block) {
            // Switched off, not failed: the schedule is healthy and the run
            // says who asked not to be mailed.
            recipientResults.push({
              kind: recipient.kind,
              id: recipient.id,
              email: recipient.email,
              status: 'skipped',
              reason: `Notification switch refused: ${block}`,
              reasonCode: refusalCodeForBlock(block),
            });
            continue;
          }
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
            // Attributes the send in `email_sending_logs` to this subtype, the
            // way every notification sender does.
            ...(notificationGate.subtypeId !== null
              ? { notificationSubtypeId: notificationGate.subtypeId }
              : {}),
            ...(recipient.kind === 'contact' ? { contactId: recipient.id } : { userId: recipient.id }),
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
            ...(result.success ? {} : { reasonCode: 'send_failed' as const }),
          });
        } catch (error) {
          recipientResults.push({
            kind: recipient.kind,
            id: recipient.id,
            email: recipient.email,
            status: 'failed',
            reason: error instanceof Error ? error.message : String(error),
            reasonCode: 'send_failed',
          });
        }
      }

      const failed = recipientResults.filter((result) => result.status === 'failed');
      return await finish({
        error:
          failed.length === sendTo.length
            ? say('scheduledReports.runError.deliveryFailed', 'Delivery failed: {{reason}}', {
                reason: failed[0]?.reason ?? say('scheduledReports.runError.unknownCause', 'no reason given'),
              })
            : null,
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
