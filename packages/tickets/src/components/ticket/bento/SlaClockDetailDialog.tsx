'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type {
  SlaDeadlineExplanation,
  SlaDiscrepancy,
  SlaEffectiveSchedule,
  SlaEvidenceGap,
  SlaPhase,
  SlaPhaseAccount,
  SlaSourceEvent,
} from '@alga-psa/shared/lib/sla/slaDeadlineExplanation';
import { useTicketDataSource } from '../TicketDataSourceContext';

type Translate = (key: string, fallback: string, options?: Record<string, unknown>) => string;

type LoadState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'error' }
  | { status: 'ready'; explanation: SlaDeadlineExplanation };

const EVENT_LABELS: Record<string, string> = {
  sla_started: 'Clock started',
  sla_paused: 'Clock paused',
  sla_resumed: 'Clock resumed',
  response_recorded: 'First response recorded',
  resolution_recorded: 'Resolution recorded',
  resolution_failed: 'Recording the resolution failed',
  priority_changed: 'Priority changed, deadlines recalculated',
  sla_policy_changed: 'Policy changed, deadlines recalculated',
  sla_policy_cleared: 'Policy removed',
  notification_sent: 'Notification sent',
  ticket_escalated: 'Ticket escalated',
  sla_response_completed: 'Timer worker closed the response clock',
  sla_resolution_completed: 'Timer worker closed the resolution clock',
  self_healed_on_closed: 'Timer worker backfilled a closed ticket',
};

const OUTCOME_LABELS: Record<SlaPhaseAccount['outcome'], string> = {
  met: 'Met',
  missed: 'Missed',
  completed: 'Completed, no target to rate against',
  running: 'Running',
  overdue: 'Overdue',
  paused: 'Paused',
  no_target: 'No target',
};

const GAP_LABELS: Record<SlaEvidenceGap, string> = {
  no_audit_events:
    'No SLA events were recorded for this ticket. Only the values stored on the ticket are shown.',
  start_event_missing:
    'No recorded event shows how this deadline was calculated. The policy, target and business hours in force are not known.',
  policy_name_not_recorded: 'The name of the policy in force was not recorded.',
  target_not_recorded: 'The target in force was not recorded.',
  schedule_not_recorded:
    'The business hours and timezone in force were not recorded. This clock started before they were captured.',
  pause_history_missing:
    'The ticket carries pause time, but no pause or resume events were recorded to explain it.',
};

const NOT_RECORDED = '—';

function formatBusinessMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours > 0) return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
  return `${rest}m`;
}

function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function makeInstantFormatter(locale: string, timeZone: string): (iso: string | null) => string {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone });
  } catch {
    // A recorded timezone the runtime does not know: fall back to UTC rather than guess.
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
  }
  return (iso) => (iso ? formatter.format(new Date(iso)) : NOT_RECORDED);
}

function weekdayName(locale: string, dayOfWeek: number): string {
  // 2024-01-07 is a Sunday; day_of_week 0 = Sunday.
  return new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2024, 0, 7 + dayOfWeek)),
  );
}

function describeDiscrepancy(
  discrepancy: SlaDiscrepancy,
  t: Translate,
  formatInstant: (iso: string | null) => string,
): string {
  const none = t('bento.sla.detail.none', 'none');
  const metText = (value: boolean | null) =>
    value === true
      ? t('bento.sla.detail.outcome.met', 'Met')
      : value === false
        ? t('bento.sla.detail.outcome.missed', 'Missed')
        : t('bento.sla.detail.notRated', 'not rated');
  switch (discrepancy.kind) {
    case 'due_mismatch':
      return t(
        'bento.sla.detail.discrepancy.due_mismatch',
        'The deadline on the ticket ({{onTicket}}) differs from the one the recorded events add up to ({{fromEvents}}).',
        {
          onTicket: discrepancy.onTicket ? formatInstant(discrepancy.onTicket) : none,
          fromEvents: discrepancy.fromEvents ? formatInstant(discrepancy.fromEvents) : none,
        },
      );
    case 'outcome_mismatch':
      return t(
        'bento.sla.detail.discrepancy.outcome_mismatch',
        'The outcome on the ticket ({{onTicket}}) differs from the recorded event ({{fromEvents}}).',
        { onTicket: metText(discrepancy.onTicket), fromEvents: metText(discrepancy.fromEvents) },
      );
    case 'worker_outcome_mismatch':
      return t(
        'bento.sla.detail.discrepancy.worker_outcome_mismatch',
        'The outcome on the ticket ({{onTicket}}) differs from what the timer worker recorded ({{fromWorker}}).',
        { onTicket: metText(discrepancy.onTicket), fromWorker: metText(discrepancy.fromWorker) },
      );
    case 'policy_mismatch':
      return t(
        'bento.sla.detail.discrepancy.policy_mismatch',
        'The policy on the ticket is not the policy of the last recorded deadline calculation.',
      );
    case 'pause_open_in_events_only':
      return t(
        'bento.sla.detail.discrepancy.pause_open_in_events_only',
        'Events show a pause from {{pausedAt}} with no resume, but the ticket is not paused.',
        { pausedAt: formatInstant(discrepancy.pausedAt) },
      );
    case 'pause_on_ticket_only':
      return t(
        'bento.sla.detail.discrepancy.pause_on_ticket_only',
        'The ticket has been paused since {{pausedAt}}, but no matching pause event was recorded.',
        { pausedAt: formatInstant(discrepancy.pausedAt) },
      );
    case 'pause_total_mismatch':
      return t(
        'bento.sla.detail.discrepancy.pause_total_mismatch',
        'Recorded pauses add up to {{fromEvents}}, but the ticket stores {{onTicket}} of pause time.',
        {
          fromEvents: formatBusinessMinutes(discrepancy.fromEvents),
          onTicket: formatBusinessMinutes(discrepancy.onTicket),
        },
      );
  }
}

function eventDetailText(
  event: SlaSourceEvent,
  phase: SlaPhase,
  t: Translate,
  formatInstant: (iso: string | null) => string,
): string {
  const parts: string[] = [];
  const { detail } = event;
  if (detail.reason) parts.push(t('bento.sla.detail.eventDetail.reason', 'reason: {{reason}}', { reason: detail.reason }));
  if (detail.thresholdPercent !== undefined) {
    parts.push(t('bento.sla.detail.eventDetail.threshold', '{{percent}}% of the target', { percent: detail.thresholdPercent }));
  }
  if (detail.met === true) parts.push(t('bento.sla.detail.outcome.met', 'Met'));
  if (detail.met === false) parts.push(t('bento.sla.detail.outcome.missed', 'Missed'));
  const due = phase === 'response' ? detail.responseDueAt : detail.resolutionDueAt;
  const shownDue = due ?? detail.dueAt;
  if (shownDue) parts.push(t('bento.sla.detail.eventDetail.due', 'deadline {{time}}', { time: formatInstant(shownDue) }));
  if (detail.pauseMinutes !== undefined) {
    parts.push(
      t('bento.sla.detail.eventDetail.paused', 'paused for {{duration}}', {
        duration: formatBusinessMinutes(detail.pauseMinutes),
      }),
    );
  }
  if (detail.error) parts.push(detail.error);
  if (event.actorName) parts.push(t('bento.sla.detail.eventDetail.by', 'by {{name}}', { name: event.actorName }));
  return parts.join(' · ');
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div id={id} className="grid grid-cols-[10rem_1fr] gap-toolbar py-fact text-sm">
      <dt className="text-[rgb(var(--color-text-500))]">{label}</dt>
      <dd className="text-[rgb(var(--color-text-800))] min-w-0 break-words">{children}</dd>
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="mt-block first:mt-0">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-500))] mb-fact">{title}</h3>
      {children}
    </section>
  );
}

function ScheduleSummary({
  schedule,
  locale,
  t,
}: {
  schedule: SlaEffectiveSchedule;
  locale: string;
  t: Translate;
}) {
  if (schedule.is_24x7) {
    return <span>{t('bento.sla.detail.schedule.always', '{{name}} — around the clock', { name: schedule.schedule_name })}</span>;
  }
  const days = [0, 1, 2, 3, 4, 5, 6].map((day) => {
    const windows = schedule.entries.filter((entry) => entry.day_of_week === day && entry.is_enabled);
    return {
      day,
      text: windows.length
        ? windows.map((entry) => `${entry.start_time}–${entry.end_time}`).join(', ')
        : t('bento.sla.detail.schedule.closed', 'closed'),
    };
  });
  return (
    <div>
      <div>{schedule.schedule_name}</div>
      <ul className="mt-fact text-xs text-[rgb(var(--color-text-600))]">
        {days.map(({ day, text }) => (
          <li key={day}>
            {weekdayName(locale, day)} {text}
          </li>
        ))}
      </ul>
      {schedule.holidays.length > 0 ? (
        <div className="mt-fact text-xs text-[rgb(var(--color-text-600))]">
          {t('bento.sla.detail.schedule.holidays', 'Holidays excluded: {{dates}}', {
            dates: schedule.holidays
              .map((holiday) => `${holiday.holiday_date} ${holiday.holiday_name}`)
              .join(', '),
          })}
        </div>
      ) : null}
    </div>
  );
}

/** The account of one clock. Exported for tests; rendered inside {@link SlaClockDetailDialog}. */
export function SlaClockAccount({
  id,
  phase,
  explanation,
  locale,
  t,
}: {
  id: string;
  phase: SlaPhase;
  explanation: SlaDeadlineExplanation;
  locale: string;
  t: Translate;
}) {
  const account = explanation.phases[phase];
  const recordedTimeZone = account.inputs?.schedule?.timezone ?? null;
  const timeZone = recordedTimeZone ?? browserTimeZone();
  const formatInstant = useMemo(() => makeInstantFormatter(locale, timeZone), [locale, timeZone]);
  const notRecorded = t('bento.sla.detail.notRecorded', 'Not recorded');

  const gaps = [...explanation.gaps, ...account.gaps];
  const discrepancies = [
    ...account.discrepancies,
    ...explanation.discrepancies.filter((item) => !('phase' in item)),
  ];
  const events = explanation.events.filter((event) => event.phase === 'both' || event.phase === phase);

  return (
    <div id={id}>
      <p id={`${id}-timezone-note`} className="text-xs text-[rgb(var(--color-text-500))]">
        {recordedTimeZone
          ? t('bento.sla.detail.timesShownRecorded', 'Times are shown in {{timezone}}, the timezone this clock ran in.', {
              timezone: timeZone,
            })
          : t(
              'bento.sla.detail.timesShownLocal',
              'Times are shown in your timezone ({{timezone}}). The timezone this clock ran in was not recorded.',
              { timezone: timeZone },
            )}
      </p>

      {discrepancies.length > 0 ? (
        <Alert id={`${id}-discrepancies`} variant="warning" className="mt-block">
          <AlertDescription>
            <div className="font-medium">
              {t('bento.sla.detail.discrepanciesTitle', 'The ticket and its recorded events disagree')}
            </div>
            <ul className="list-disc pl-indent mt-fact">
              {discrepancies.map((item, index) => (
                <li key={`${item.kind}-${index}`} data-discrepancy={item.kind}>
                  {describeDiscrepancy(item, t, formatInstant)}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {gaps.length > 0 ? (
        <Alert id={`${id}-gaps`} variant="info" className="mt-block">
          <AlertDescription>
            <div className="font-medium">{t('bento.sla.detail.gapsTitle', 'Missing historical evidence')}</div>
            <ul className="list-disc pl-indent mt-fact">
              {gaps.map((gap) => (
                <li key={gap} data-gap={gap}>
                  {t(`bento.sla.detail.gap.${gap}`, GAP_LABELS[gap])}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      <Section id={`${id}-inputs`} title={t('bento.sla.detail.section.inputs', 'What the clock ran on')}>
        <dl>
          <Field id={`${id}-policy`} label={t('bento.sla.detail.field.policy', 'Policy')}>
            {account.inputs?.policyName ?? notRecorded}
            {explanation.currentPolicy ? (
              <div id={`${id}-current-policy`} className="text-xs text-[rgb(var(--color-text-500))]">
                {t(
                  'bento.sla.detail.currentPolicy',
                  'Policy on the ticket today: {{name}}. Its present settings may differ from what this clock ran on.',
                  { name: explanation.currentPolicy.policyName ?? NOT_RECORDED },
                )}
              </div>
            ) : null}
          </Field>
          <Field id={`${id}-target`} label={t('bento.sla.detail.field.target', 'Target')}>
            {account.inputs
              ? account.inputs.targetMinutes !== null
                ? formatBusinessMinutes(account.inputs.targetMinutes)
                : account.gaps.includes('target_not_recorded')
                  ? notRecorded
                  : t('bento.sla.detail.outcome.no_target', 'No target')
              : notRecorded}
          </Field>
          <Field id={`${id}-business-hours`} label={t('bento.sla.detail.field.businessHours', 'Business hours')}>
            {account.inputs?.schedule ? (
              <ScheduleSummary schedule={account.inputs.schedule} locale={locale} t={t} />
            ) : (
              notRecorded
            )}
          </Field>
          <Field id={`${id}-timezone`} label={t('bento.sla.detail.field.timezone', 'Timezone')}>
            {recordedTimeZone ?? notRecorded}
          </Field>
          {account.inputs ? (
            <Field id={`${id}-inputs-source`} label={t('bento.sla.detail.field.inputsSource', 'Recorded by')}>
              {t(`bento.sla.detail.event.${account.inputs.sourceEventType}`, EVENT_LABELS[account.inputs.sourceEventType] ?? account.inputs.sourceEventType)}
              {' · '}
              {formatInstant(account.inputs.recordedAt)}
            </Field>
          ) : null}
        </dl>
      </Section>

      <Section id={`${id}-clock`} title={t('bento.sla.detail.section.clock', 'Clock')}>
        <dl>
          <Field id={`${id}-started`} label={t('bento.sla.detail.field.started', 'Started')}>
            {account.startedAt ? formatInstant(account.startedAt) : notRecorded}
          </Field>
          <Field id={`${id}-calculated-due`} label={t('bento.sla.detail.field.calculatedDue', 'Deadline as calculated')}>
            {account.inputs?.calculatedDueAt ? formatInstant(account.inputs.calculatedDueAt) : notRecorded}
          </Field>
          <Field id={`${id}-recorded-due`} label={t('bento.sla.detail.field.recordedDue', 'Deadline on the ticket')}>
            {account.recordedDueAt ? formatInstant(account.recordedDueAt) : t('bento.sla.detail.none', 'none')}
          </Field>
          <Field
            id={`${id}-completed`}
            label={
              phase === 'response'
                ? t('bento.sla.detail.field.responded', 'First response')
                : t('bento.sla.detail.field.resolved', 'Resolved')
            }
          >
            {account.completedAt ? formatInstant(account.completedAt) : t('bento.sla.detail.notYet', 'Not yet')}
          </Field>
          <Field id={`${id}-outcome`} label={t('bento.sla.detail.field.outcome', 'Outcome')}>
            {t(`bento.sla.detail.outcome.${account.outcome}`, OUTCOME_LABELS[account.outcome])}
          </Field>
        </dl>
      </Section>

      <Section id={`${id}-pauses`} title={t('bento.sla.detail.section.pauses', 'Pauses')}>
        {account.pauses.length === 0 ? (
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('bento.sla.detail.pause.none', 'No pauses were recorded while this clock ran.')}
          </p>
        ) : (
          <ul className="text-sm text-[rgb(var(--color-text-800))]">
            {account.pauses.map((pause, index) => (
              <li key={`${pause.pausedAt}-${index}`} className="py-title">
                {pause.resumedAt
                  ? t('bento.sla.detail.pause.closed', 'Paused {{from}}, resumed {{to}}', {
                      from: formatInstant(pause.pausedAt),
                      to: formatInstant(pause.resumedAt),
                    })
                  : t('bento.sla.detail.pause.open', 'Paused {{from}}, not resumed', {
                      from: formatInstant(pause.pausedAt),
                    })}
                {pause.minutes !== null ? ` (${formatBusinessMinutes(pause.minutes)})` : ''}
                {pause.reason ? ` · ${t('bento.sla.detail.eventDetail.reason', 'reason: {{reason}}', { reason: pause.reason })}` : ''}
                {pause.shiftedDeadline ? ` · ${t('bento.sla.detail.pause.movedDeadline', 'deadline moved back by the same time')}` : ''}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section id={`${id}-events`} title={t('bento.sla.detail.section.events', 'Source events, oldest first')}>
        {events.length === 0 ? (
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('bento.sla.detail.noEvents', 'No events were recorded.')}
          </p>
        ) : (
          <ol className="text-sm">
            {events.map((event) => {
              const detail = eventDetailText(event, phase, t, formatInstant);
              return (
                <li key={event.id} data-event-type={event.type} className="grid grid-cols-[10rem_1fr] gap-toolbar py-fact">
                  <span className="text-[rgb(var(--color-text-500))]">{formatInstant(event.at)}</span>
                  <span className="text-[rgb(var(--color-text-800))] min-w-0 break-words">
                    {t(`bento.sla.detail.event.${event.type}`, EVENT_LABELS[event.type] ?? event.type)}
                    {detail ? <span className="text-[rgb(var(--color-text-500))]"> · {detail}</span> : null}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
      </Section>
    </div>
  );
}

interface SlaClockDetailDialogProps {
  id: string;
  ticketId: string;
  phase: SlaPhase;
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Read-only account of one SLA clock: which policy, target and business hours
 * it ran on, its pauses and outcome, and the events behind it. Shows what was
 * recorded while the clock ran, with gaps and disagreements called out.
 */
export function SlaClockDetailDialog({ id, ticketId, phase, isOpen, onClose }: SlaClockDetailDialogProps) {
  const { t, i18n } = useTranslation('features/tickets');
  const { getTicketSlaDeadlineExplanation } = useTicketDataSource().tiles;
  const [state, setState] = useState<LoadState>({ status: 'loading' });

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setState({ status: 'loading' });
    getTicketSlaDeadlineExplanation(ticketId)
      .then((result) => {
        if (cancelled) return;
        if (!result) setState({ status: 'unavailable' });
        else if (isActionMessageError(result) || isActionPermissionError(result)) setState({ status: 'error' });
        else setState({ status: 'ready', explanation: result });
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, ticketId, getTicketSlaDeadlineExplanation]);

  const title =
    phase === 'response'
      ? t('bento.sla.detail.title.response', 'First response deadline')
      : t('bento.sla.detail.title.resolution', 'Resolution deadline');

  const footer = (
    <div className="flex justify-end">
      <Button id={`${id}-close`} variant="outline" onClick={onClose}>
        {t('bento.sla.detail.close', 'Close')}
      </Button>
    </div>
  );

  return (
    <Dialog id={id} isOpen={isOpen} onClose={onClose} title={title} footer={footer} className="max-w-2xl">
      <DialogContent>
        {state.status === 'loading' ? (
          <LoadingIndicator
            className="py-empty justify-center"
            spinnerProps={{ size: 'sm' }}
            text={t('bento.sla.detail.loading', 'Loading the recorded evidence…')}
          />
        ) : null}
        {state.status === 'unavailable' ? (
          <p id={`${id}-unavailable`} className="text-sm text-[rgb(var(--color-text-600))]">
            {t('bento.sla.detail.unavailable', 'The deadline account is not available for this ticket.')}
          </p>
        ) : null}
        {state.status === 'error' ? (
          <Alert id={`${id}-error`} variant="destructive">
            <AlertDescription>
              {t('bento.sla.detail.loadFailed', 'The deadline account could not be loaded. You may not have access to this ticket.')}
            </AlertDescription>
          </Alert>
        ) : null}
        {state.status === 'ready' ? (
          <SlaClockAccount
            id={`${id}-account`}
            phase={phase}
            explanation={state.explanation}
            locale={i18n.language || 'en'}
            t={t as unknown as Translate}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export default SlaClockDetailDialog;
