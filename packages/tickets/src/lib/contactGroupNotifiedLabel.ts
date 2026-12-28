import type { TicketActivityRow } from '@alga-psa/shared/lib/ticketActivity';

/** Which contact group an email round went to, and how many of its members it reached. */
export function contactGroupNotifiedLabel(
  activity: Pick<TicketActivityRow, 'details'>,
  t: (key: string, options: Record<string, unknown> & { defaultValue: string }) => string,
): string {
  const details = (activity.details ?? {}) as {
    group_name?: string;
    member_count?: number;
    notified_count?: number;
  };
  const group = details.group_name ?? '';
  const count = details.member_count ?? 0;
  const notified = details.notified_count ?? 0;
  if (count === 0) {
    return t('activityTimeline.events.contactGroupNotifiedNobody', { defaultValue: 'Nobody in contact group {{group}} was notified: no active member has an email address', group });
  }
  return notified < count
    ? t('activityTimeline.events.contactGroupNotifiedPartly', { defaultValue: 'Contact group {{group}} notified: {{notified}} of {{count}} members', group, notified, count })
    : t('activityTimeline.events.contactGroupNotified', { defaultValue: 'Contact group {{group}} notified: {{count}} members', group, count });
}
