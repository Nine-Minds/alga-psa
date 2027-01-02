'use client';

import { translateReportMessage } from '@alga-psa/reporting/lib/schedulable/messages';

/**
 * The scheduled reports of this workspace: what is set up, when it next goes
 * out, and what went wrong last time.
 *
 * The list only shows schedules of reports the viewer may see, and only offers
 * pause / edit / delete / send-now on the ones they may manage (their own, or
 * any of them for an MSP Admin) — `canManage` comes back per row from the
 * action, which is also where the rule is enforced.
 */

import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
// The catalog and the shapes, not the schedulable barrel: the barrel re-exports
// the store and the access rule (both import @alga-psa/db), which a client
// component may not pull into its bundle.
import { findSchedulableReport } from '@alga-psa/reporting/lib/schedulable/catalog';
import {
  RECIPIENT_REFUSAL_LABELS,
  type PausedReason,
  type RecipientResult,
  type ReportSchedule,
} from '@alga-psa/reporting/lib/schedulable/types';
import { RELATIVE_RANGE_LABELS } from '@alga-psa/reporting/actions/relativeRange';
import {
  deleteReportSchedule,
  listReportSchedules,
  sendReportScheduleNow,
  setReportSchedulePaused,
} from '@alga-psa/reporting/actions/reportScheduleActions';
import ScheduleReportDialog from './ScheduleReportDialog';

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

const WEEKDAY_LABELS = [
  { key: 'scheduledReports.weekday.monday', defaultValue: 'Monday' },
  { key: 'scheduledReports.weekday.tuesday', defaultValue: 'Tuesday' },
  { key: 'scheduledReports.weekday.wednesday', defaultValue: 'Wednesday' },
  { key: 'scheduledReports.weekday.thursday', defaultValue: 'Thursday' },
  { key: 'scheduledReports.weekday.friday', defaultValue: 'Friday' },
  { key: 'scheduledReports.weekday.saturday', defaultValue: 'Saturday' },
  { key: 'scheduledReports.weekday.sunday', defaultValue: 'Sunday' },
];

/** Every system pause reason says what to fix; `manual` just says who paused it. */
const PAUSED_REASON_LABELS: Record<PausedReason, { key: string; defaultValue: string }> = {
  manual: { key: 'scheduledReports.pausedReason.manual', defaultValue: 'Paused by hand' },
  report_missing: {
    key: 'scheduledReports.pausedReason.reportMissing',
    defaultValue: 'This report can no longer be delivered by email.',
  },
  owner_missing: {
    key: 'scheduledReports.pausedReason.ownerMissing',
    defaultValue: 'The owner of this schedule no longer exists.',
  },
  owner_inactive: {
    key: 'scheduledReports.pausedReason.ownerInactive',
    defaultValue: 'The owner of this schedule has been deactivated.',
  },
  owner_lost_permission: {
    key: 'scheduledReports.pausedReason.ownerLostPermission',
    defaultValue: 'The owner no longer has permission to read this report.',
  },
  owner_lost_client_access: {
    key: 'scheduledReports.pausedReason.ownerLostClientAccess',
    defaultValue: 'The owner no longer has access to the clients this report covers.',
  },
  tier_not_included: {
    key: 'scheduledReports.pausedReason.tierNotIncluded',
    defaultValue: 'This report is not included in the workspace plan any more.',
  },
  product_not_included: {
    key: 'scheduledReports.pausedReason.productNotIncluded',
    defaultValue: 'This report is not part of the workspace product any more.',
  },
  owner_refused_mid_run: {
    key: 'scheduledReports.pausedReason.ownerRefusedMidRun',
    defaultValue: 'The report refused to run for its owner, so nothing was sent.',
  },
  too_many_failures: {
    key: 'scheduledReports.pausedReason.tooManyFailures',
    defaultValue: 'Delivery failed too many times in a row.',
  },
};

/**
 * Why a recipient was skipped, in this viewer's language.
 *
 * The run stores a code beside the English detail the job logged; an older run
 * written before the codes existed falls back to that detail rather than showing
 * nothing.
 */
function recipientSkipReason(warning: RecipientResult, t: TranslateFn): string {
  const copy = warning.reasonCode ? RECIPIENT_REFUSAL_LABELS[warning.reasonCode] : undefined;
  return copy ? t(copy.key, { defaultValue: copy.defaultValue }) : warning.reason ?? '';
}

function describeCadence(schedule: ReportSchedule, t: TranslateFn): string {
  if (schedule.recurrence.frequency === 'weekly') {
    const day = WEEKDAY_LABELS[schedule.recurrence.weekday - 1];
    return t('scheduledReports.cadenceSummary.weekly', {
      defaultValue: 'Weekly on {{day}} at {{time}}',
      day: day ? t(day.key, { defaultValue: day.defaultValue }) : String(schedule.recurrence.weekday),
      time: schedule.sendTime,
    });
  }
  const day = schedule.recurrence.day;
  return t('scheduledReports.cadenceSummary.monthly', {
    defaultValue: 'Monthly on day {{day}} at {{time}}',
    day:
      day === 'last'
        ? t('scheduledReports.monthDay.last', { defaultValue: 'Last day of the month' })
        : String(day),
    time: schedule.sendTime,
  });
}

/** A returned action refusal, as the errorHandling payloads actually shape it. */
function isRefusal(value: unknown): boolean {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export default function ScheduledReportsList() {
  const { t } = useTranslation('msp/reports');
  const { formatDate } = useFormatters();
  const [schedules, setSchedules] = useState<ReportSchedule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<ReportSchedule | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ReportSchedule | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await listReportSchedules();
      if (isRefusal(result)) {
        setError(getErrorMessage(result));
        setSchedules([]);
        return;
      }
      setError(null);
      setSchedules(result as ReportSchedule[]);
    } catch {
      setError(t('scheduledReports.errors.loadFailed', { defaultValue: 'Scheduled reports could not be loaded.' }));
      setSchedules([]);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = useCallback(
    async (schedule: ReportSchedule, run: () => Promise<unknown>, successMessage?: string) => {
      setBusyId(schedule.scheduleId);
      setNotice(null);
      try {
        const result = await run();
        if (isRefusal(result)) {
          await load();
          setError(getErrorMessage(result));
          return;
        }
        setError(null);
        if (successMessage) setNotice(successMessage);
        await load();
      } catch {
        setError(t('scheduledReports.errors.actionFailed', { defaultValue: 'The schedule action failed. Please try again.' }));
      } finally {
        setBusyId(null);
      }
    },
    [load, t],
  );

  const formatInstant = (value: string | null): string =>
    value
      ? formatDate(new Date(value), {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : t('scheduledReports.never', { defaultValue: '—' });

  return (
    <Card id="reports-scheduled-list" role="region" aria-labelledby="reports-scheduled-title">
      <CardHeader>
        <CardTitle id="reports-scheduled-title">{t('scheduledReports.title', { defaultValue: 'Scheduled reports' })}</CardTitle>
        <p className="mt-title text-sm text-[rgb(var(--color-text-500))]">
          {t('scheduledReports.description', {
            defaultValue: 'Reports emailed on a cadence. Each one runs with the access of the person who set it up.',
          })}
        </p>
        {/* The cadence below is a workspace wall clock; the next/last run beside
            it is formatted in the reader's own zone. Said once, here, rather
            than labelling every row twice. */}
        <p className="mt-fact text-xs text-[rgb(var(--color-text-500))]">
          {t('scheduledReports.timezoneNote', {
            defaultValue: 'Cadence times are in the workspace timezone; run times are shown in yours.',
          })}
        </p>
      </CardHeader>
      <CardContent className="space-y-block">
        {error ? (
          <p id="reports-scheduled-error" role="alert" className="text-sm text-[rgb(var(--color-destructive))]">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p id="reports-scheduled-notice" role="status" className="text-sm text-[rgb(var(--color-text-600))]">
            {notice}
          </p>
        ) : null}

        {schedules === null ? (
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('scheduledReports.loading', { defaultValue: 'Loading scheduled reports…' })}
          </p>
        ) : schedules.length === 0 ? (
          // Only an invitation when the list really is empty: a refusal above
          // already says why there is nothing here.
          error ? null : (
            <p className="text-sm text-[rgb(var(--color-text-500))]">
              {t('scheduledReports.empty', {
                defaultValue: 'Nothing is scheduled yet. Use "Schedule" on a report above.',
              })}
            </p>
          )
        ) : (
          <div className="divide-y divide-[rgb(var(--color-border-200))]">
            {schedules.map((schedule) => {
              const report = findSchedulableReport(schedule.reportId);
              const rangeToken = schedule.parameters.rangeToken;
              const busy = busyId === schedule.scheduleId;
              return (
                <div key={schedule.scheduleId} className="py-list-row">
                  <div className="flex flex-wrap items-start justify-between gap-toolbar">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-toolbar">
                        <span className="font-medium text-[rgb(var(--color-text-900))]">{schedule.name}</span>
                        {schedule.isPaused ? (
                          <Badge variant="warning">
                            {t('scheduledReports.status.paused', { defaultValue: 'Paused' })}
                          </Badge>
                        ) : (
                          <Badge variant="success">
                            {t('scheduledReports.status.active', { defaultValue: 'Active' })}
                          </Badge>
                        )}
                      </div>
                      <p className="mt-fact text-xs text-[rgb(var(--color-text-500))]">
                        {report ? t(report.titleKey, { defaultValue: report.titleDefault }) : schedule.reportId}
                        {' · '}
                        {describeCadence(schedule, t)}
                        {rangeToken
                          ? ` · ${t(RELATIVE_RANGE_LABELS[rangeToken].key, {
                              defaultValue: RELATIVE_RANGE_LABELS[rangeToken].defaultValue,
                            })}`
                          : ''}
                      </p>
                      <p className="mt-fact text-xs text-[rgb(var(--color-text-500))]">
                        {t('scheduledReports.nextRun', { defaultValue: 'Next run' })}:{' '}
                        {schedule.isPaused
                          ? t('scheduledReports.status.paused', { defaultValue: 'Paused' })
                          : formatInstant(schedule.nextRunAt)}
                        {' · '}
                        {t('scheduledReports.lastRun', { defaultValue: 'Last run' })}:{' '}
                        {formatInstant(schedule.lastRunAt)}
                        {schedule.ownerName
                          ? ` · ${t('scheduledReports.owner', { defaultValue: 'Owner' })}: ${schedule.ownerName}`
                          : ''}
                      </p>
                      {schedule.isPaused && schedule.pausedReason ? (
                        <p className="mt-fact text-xs text-[rgb(var(--color-text-700))]">
                          {t(PAUSED_REASON_LABELS[schedule.pausedReason].key, {
                            defaultValue: PAUSED_REASON_LABELS[schedule.pausedReason].defaultValue,
                          })}
                        </p>
                      ) : null}
                      {schedule.lastError ? (
                        <p className="mt-fact text-xs text-[rgb(var(--color-destructive))]">
                          {t('scheduledReports.lastError', { defaultValue: 'Last error' })}: {translateReportMessage(schedule.lastError, t)}
                        </p>
                      ) : null}
                      {schedule.lastRunWarnings.length > 0 ? (
                        <ul className="mt-fact space-y-title text-xs text-[rgb(var(--color-text-600))]">
                          {schedule.lastRunWarnings.map((warning) => (
                            <li key={`${warning.kind}-${warning.id}`}>
                              {warning.status === 'failed'
                                ? t('scheduledReports.recipientFailed', {
                                    defaultValue: 'Delivery to {{email}} failed: {{reason}}',
                                    email: warning.email ?? '',
                                    reason: recipientSkipReason(warning, t),
                                  })
                                : t('scheduledReports.recipientSkipped', {
                                    defaultValue: 'A recipient was skipped: {{reason}}',
                                    // The run records a reason code beside its
                                    // English detail, so the skip reads in this
                                    // viewer's language rather than the job's.
                                    reason: recipientSkipReason(warning, t),
                                  })}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>

                    {schedule.canManage || schedule.canDelete ? (
                      <div className="flex flex-wrap items-center gap-toolbar">
                        {schedule.canManage ? <>
                        <Button
                          id={`reports-schedule-sendnow-${schedule.scheduleId}`}
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            act(
                              schedule,
                              () => sendReportScheduleNow(schedule.scheduleId),
                              t('scheduledReports.sendNowQueued', {
                                defaultValue: 'The report is being sent now.',
                              }),
                            )
                          }
                        >
                          {t('scheduledReports.actions.sendNow', { defaultValue: 'Send now' })}
                        </Button>
                        <Button
                          id={`reports-schedule-pause-${schedule.scheduleId}`}
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            act(schedule, () =>
                              setReportSchedulePaused(schedule.scheduleId, !schedule.isPaused),
                            )
                          }
                        >
                          {schedule.isPaused
                            ? t('scheduledReports.actions.resume', { defaultValue: 'Resume' })
                            : t('scheduledReports.actions.pause', { defaultValue: 'Pause' })}
                        </Button>
                        <Button
                          id={`reports-schedule-edit-${schedule.scheduleId}`}
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => setEditing(schedule)}
                        >
                          {t('scheduledReports.actions.edit', { defaultValue: 'Edit' })}
                        </Button>
                        </> : null}
                        {schedule.canDelete ? <Button
                          id={`reports-schedule-delete-${schedule.scheduleId}`}
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => setPendingDelete(schedule)}
                        >
                          {t('scheduledReports.actions.delete', { defaultValue: 'Delete' })}
                        </Button> : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>

      {editing ? (
        <ScheduleReportDialog
          isOpen
          reportId={editing.reportId}
          schedule={editing}
          onClose={() => setEditing(null)}
          onSaved={() => void load()}
        />
      ) : null}

      <ConfirmationDialog
        id="reports-schedule-delete-confirm"
        isOpen={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={async () => {
          const target = pendingDelete;
          setPendingDelete(null);
          if (target) await act(target, () => deleteReportSchedule(target.scheduleId));
        }}
        title={t('scheduledReports.deleteTitle', { defaultValue: 'Delete this scheduled report?' })}
        message={t('scheduledReports.deleteMessage', {
          defaultValue: 'It will stop being emailed. Its run history is removed with it.',
        })}
        confirmLabel={t('scheduledReports.actions.delete', { defaultValue: 'Delete' })}
      />
    </Card>
  );
}
