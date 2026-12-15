import type { InternalNotification } from '../types/internalNotification';

/**
 * A notification only toasts if it was created within this window. The live
 * signal arrives within seconds of creation; the window absorbs refresh latency
 * and modest client/server clock skew, while keeping an old backlog item that
 * first appears for any other reason (e.g. it scrolls into the page limit) from
 * toasting.
 */
export const TOAST_FRESHNESS_WINDOW_MS = 2 * 60 * 1000;

export type NotificationRefreshSource = 'initial' | 'signal' | 'other';

/**
 * Diffs a refreshed notification list against the ids already seen.
 *
 * Returns the notifications that should toast (empty unless `source` is
 * `'signal'`), and mutates `seen` to include every id in the list. Because every
 * refresh, toasting or not, records its ids, a backlog is never mistaken for new
 * arrivals later, and an id is returned at most once.
 */
export function collectArrivalToasts(
  seen: Set<string>,
  notifications: InternalNotification[],
  source: NotificationRefreshSource,
  now: number = Date.now()
): InternalNotification[] {
  const arrivals: InternalNotification[] = [];
  for (const notification of notifications) {
    const id = notification.internal_notification_id;
    if (seen.has(id)) continue;
    seen.add(id);
    if (source !== 'signal') continue;
    if (notification.is_read || !notification.toast_on_arrival) continue;
    const createdAt = Date.parse(notification.created_at);
    if (!Number.isFinite(createdAt) || now - createdAt > TOAST_FRESHNESS_WINDOW_MS) continue;
    arrivals.push(notification);
  }
  return arrivals;
}
