import type { InternalNotification } from '../types/internalNotification';

/**
 * The notification fields the bell and dropdown render. The directory shell sends only these on first
 * paint; a later refresh replaces the list with full records from the action. A plain module (no client
 * directive) so server code can import the field list.
 */
export const INBOX_SEED_FIELDS = [
  'internal_notification_id', 'title', 'message', 'type', 'priority', 'category', 'link', 'metadata', 'is_read', 'created_at',
] as const;

export type InboxSeedNotification = Pick<InternalNotification, (typeof INBOX_SEED_FIELDS)[number]>;
