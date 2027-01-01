/**
 * What an activity entry may print for one changed field, shared by both timeline renderers.
 *
 * A value is printed only when it is safe to read: a resolved label, or a plain value the field
 * really holds (title, URL, response state, ITIL level, a date). A bare ID is never printed, and a
 * value is only called "cleared" when the new value is empty.
 */

export interface TimelineFieldChange {
  old?: unknown;
  new?: unknown;
  oldLabel?: string | null;
  newLabel?: string | null;
  redacted?: boolean;
}

export type TimelineDateFormatter = (date: Date) => string;

const DATE_FIELDS = new Set(['due_date', 'closed_at']);
const PLAIN_FIELDS = new Set(['title', 'url', 'response_state', 'itil_impact', 'itil_urgency']);

const defaultDateFormatter: TimelineDateFormatter = (date) =>
  date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });

const isEmpty = (value: unknown): boolean =>
  value == null || (typeof value === 'string' && value.trim() === '');

function plainText(field: string, value: unknown, formatDate: TimelineDateFormatter): string | null {
  if (isEmpty(value)) return null;
  if (DATE_FIELDS.has(field)) {
    const date = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : formatDate(date);
  }
  if (!PLAIN_FIELDS.has(field)) return null;
  const text = String(value).trim();
  return field === 'response_state' ? text.replace(/_/g, ' ') : text;
}

function sideText(
  field: string,
  value: unknown,
  label: string | null | undefined,
  formatDate: TimelineDateFormatter,
): string | null {
  if (typeof label === 'string' && label.trim()) return label.trim();
  return plainText(field, value, formatDate);
}

export type TimelineFieldText =
  | { kind: 'cleared' }
  | { kind: 'value'; to: string; from: string | null }
  | { kind: 'unknown' };

/** Strips a trailing `_id`, the same key the label tables use. */
export const timelineFieldKey = (field: string): string => field.replace(/_id$/, '');

export function describeFieldChangeValue(
  field: string,
  change: TimelineFieldChange | null | undefined,
  formatDate: TimelineDateFormatter = defaultDateFormatter,
): TimelineFieldText {
  if (!change) return { kind: 'unknown' };
  if (isEmpty(change.new) && isEmpty(change.newLabel)) return { kind: 'cleared' };
  const to = sideText(field, change.new, change.newLabel, formatDate);
  if (to == null) return { kind: 'unknown' };
  return { kind: 'value', to, from: sideText(field, change.old, change.oldLabel, formatDate) };
}

/** Renders a described field change; the component supplies wording for each shape, this owns the branching. */
export function foldFieldChangeText<R>(
  text: TimelineFieldText,
  render: {
    value: (value: { to: string; from: string | null }) => R;
    cleared: () => R;
    plain: () => R;
  },
): R {
  switch (text.kind) {
    case 'value':
      return render.value({ to: text.to, from: text.from });
    case 'cleared':
      return render.cleared();
    default:
      return render.plain();
  }
}

/** The watcher as recorded on the row: name, else email, never an ID. */
export function watcherDisplay(details: unknown): string | null {
  const d = (details ?? {}) as { watcher_name?: unknown; watcher_email?: unknown };
  const name = typeof d.watcher_name === 'string' ? d.watcher_name.trim() : '';
  if (name) return name;
  const email = typeof d.watcher_email === 'string' ? d.watcher_email.trim() : '';
  return email || null;
}

export type BundleMembershipWording =
  | { kind: 'joined'; to: string | null }
  | { kind: 'left'; from: string | null }
  | { kind: 'promoted'; from: string | null }
  | { kind: 'changed'; from: string | null; to: string | null };

/**
 * A bundle move as the timeline says it: the master is always a ticket number (the label the
 * writer resolved), never an ID. Null when the entry does not move the ticket in a bundle.
 */
export function bundleMembershipWording(
  changes: unknown,
  details: unknown,
): BundleMembershipWording | null {
  const change = (changes as Record<string, TimelineFieldChange | undefined> | null | undefined)?.master_ticket_id;
  if (!change) return null;
  const number = (label: unknown): string | null =>
    typeof label === 'string' && label.trim() ? label.trim() : null;
  const from = number(change.oldLabel);
  const to = number(change.newLabel);
  const hasOld = !isEmpty(change.old);
  const hasNew = !isEmpty(change.new);
  if (!hasOld && hasNew) return { kind: 'joined', to };
  if (hasOld && !hasNew) {
    return (details as { bundle_role?: unknown } | null | undefined)?.bundle_role === 'promoted'
      ? { kind: 'promoted', from }
      : { kind: 'left', from };
  }
  if (hasOld && hasNew) return { kind: 'changed', from, to };
  return null;
}
