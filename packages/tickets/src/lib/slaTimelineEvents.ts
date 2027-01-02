/**
 * Wording for the SLA events ticket history shows next to each other: the alert a technician was
 * sent, the outcome the SLA engine recorded, and any correction made since
 * (ee/docs/plans/2026-11-17-sla-correction-accountability, F003).
 *
 * Pure and hook-free so both timeline renderers (the grid Timeline tile and the classic Activity
 * table) say the same thing, and so the wording can be unit-tested.
 */

import type { TicketTimelineSlaEvent } from '@alga-psa/shared/lib/ticketActivity';

/** `t(key, englishDefault, interpolationValues)`. Keys live in the `features/tickets` namespace. */
export type SlaTimelineTranslator = (
  key: string,
  ...args: [fallback: string] | [fallback: string, values: Record<string, unknown>]
) => string;

/** Formats an ISO instant for display (date and time). */
export type SlaTimelineInstantFormatter = (iso: string) => string;

export interface SlaTimelineChange {
  field: string;
  from: string;
  to: string;
  /** "Outcome: Breached → Met" */
  text: string;
}

export interface SlaTimelineDescription {
  kind: TicketTimelineSlaEvent['kind'];
  /** A person corrected the record (rather than the SLA engine reporting an alert or outcome). */
  isCorrection: boolean;
  /** One-line statement of what happened. */
  title: string;
  /** Who did it: the correcting user, or the SLA engine for alerts and recorded outcomes. */
  actor: string;
  /** Whether a person (rather than the SLA engine) is the actor. */
  actorIsUser: boolean;
  /** `kind === 'correction'`: the before → after of each corrected value. */
  changes: SlaTimelineChange[];
  /** `kind === 'correction'`: the reason the corrector gave. */
  reason: string | null;
}

const CORRECTION_FIELDS = ['met', 'at', 'due_at'] as const;

/** Whether this SLA event is a correction (kept out of the components so their data-source seam stays kind-agnostic). */
export function isSlaCorrection(event: TicketTimelineSlaEvent): boolean {
  return event.kind === 'correction';
}

function phaseLabel(phase: TicketTimelineSlaEvent['phase'], t: SlaTimelineTranslator): string {
  if (phase === 'response') return t('slaHistory.phase.response', 'Response SLA');
  if (phase === 'resolution') return t('slaHistory.phase.resolution', 'Resolution SLA');
  return t('slaHistory.phase.unknown', 'SLA');
}

function fieldLabel(field: (typeof CORRECTION_FIELDS)[number], t: SlaTimelineTranslator): string {
  if (field === 'met') return t('slaHistory.field.met', 'Outcome');
  if (field === 'at') return t('slaHistory.field.at', 'Completed');
  return t('slaHistory.field.dueAt', 'Due');
}

function valueLabel(
  field: (typeof CORRECTION_FIELDS)[number],
  value: unknown,
  t: SlaTimelineTranslator,
  formatInstant: SlaTimelineInstantFormatter,
): string {
  if (value === null || value === undefined) return t('slaHistory.value.none', 'Not set');
  if (field === 'met') {
    return value ? t('slaHistory.value.met', 'Met') : t('slaHistory.value.breached', 'Breached');
  }
  return typeof value === 'string' ? formatInstant(value) : String(value);
}

export function describeSlaTimelineEvent(
  event: TicketTimelineSlaEvent,
  t: SlaTimelineTranslator,
  formatInstant: SlaTimelineInstantFormatter,
): SlaTimelineDescription {
  const phase = phaseLabel(event.phase, t);
  const engine = t('slaHistory.actor.engine', 'SLA monitoring');

  if (event.kind === 'correction' && event.correction) {
    const actor = event.actor_display_name || t('slaHistory.actor.unknownUser', 'A user');
    const { prior, corrected, reason } = event.correction;
    const changes: SlaTimelineChange[] = CORRECTION_FIELDS
      .filter((field) => field in prior || field in corrected)
      .filter((field) => prior[field] !== corrected[field])
      .map((field) => {
        const label = fieldLabel(field, t);
        const from = valueLabel(field, prior[field], t, formatInstant);
        const to = valueLabel(field, corrected[field], t, formatInstant);
        return {
          field: label,
          from,
          to,
          text: t('slaHistory.correction.change', '{{field}}: {{from}} → {{to}}', { field: label, from, to }),
        };
      });
    return {
      kind: 'correction',
      isCorrection: true,
      title: t('slaHistory.correction.title', '{{actor}} corrected the {{phase}}', { actor, phase }),
      actor,
      actorIsUser: true,
      changes,
      reason: reason || null,
    };
  }

  if (event.kind === 'alert') {
    const percent = event.alert?.threshold_percent ?? null;
    let title: string;
    if (event.alert?.type === 'breach') {
      title = t('slaHistory.alert.breach', '{{phase}} breach alert sent', { phase });
    } else if (percent !== null) {
      title = t('slaHistory.alert.warning', '{{phase}} warning sent at {{percent}}%', { phase, percent });
    } else {
      title = t('slaHistory.alert.generic', '{{phase}} alert sent', { phase });
    }
    return { kind: 'alert', isCorrection: false, title, actor: engine, actorIsUser: false, changes: [], reason: null };
  }

  const met = event.outcome?.met ?? null;
  let title: string;
  if (met === true) title = t('slaHistory.outcome.met', '{{phase}} recorded as met', { phase });
  else if (met === false) title = t('slaHistory.outcome.breached', '{{phase}} recorded as breached', { phase });
  else title = t('slaHistory.outcome.recorded', '{{phase}} outcome recorded', { phase });
  return { kind: 'outcome', isCorrection: false, title, actor: engine, actorIsUser: false, changes: [], reason: null };
}
