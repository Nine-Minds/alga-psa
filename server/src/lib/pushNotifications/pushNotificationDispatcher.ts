import logger from '@alga-psa/core/logger';
import { getConnection, isTenantSuspended } from '@alga-psa/db';
import { getActivePushTokensForUser, meetsPushPriorityThreshold } from './pushTokenService';
import {
  buildGenericPushMessage,
  buildScheduleReminderPushMessage,
  buildTaskPushMessage,
  buildTicketPushMessage,
  sendPushNotifications,
} from './expoPushService';

const TICKET_PUSH_TEMPLATES = new Set([
  'ticket-created',
  'ticket-assigned',
  'ticket-reassigned',
  'ticket-team-assigned',
  'ticket-board-created',
  'ticket-board-status-entered',
  'ticket-board-client-reply-unassigned',
  'ticket-board-customer-reply',
  'ticket-board-unassigned-escalation',
  'ticket-additional-agent-assigned',
  'ticket-additional-agent-added',
  'ticket-comment-added',
  'ticket-comment-added-client',
  'ticket-comment-updated',
  'ticket-status-changed',
  'ticket-priority-changed',
  'ticket-closed',
  'ticket-updated',
  'sla-warning',
  'sla-breach',
  'sla-escalation',
  // A ticket comment that @mentions the user.
  'user-mentioned-in-comment',
]);

const TASK_PUSH_TEMPLATES = new Set([
  'task-assigned',
  'task-additional-agent-assigned',
  'task-additional-agent-added',
  'task-comment-added',
]);

const SCHEDULE_PUSH_TEMPLATES = new Set([
  'schedule-entry-reminder',
  'schedule-entry-reminder-now',
]);

// Mobile 2.0.0 still schedules local reminders and does not disable them when
// server delivery is present. Gate schedule reminder pushes to releases at or
// above this version (overridable via SCHEDULE_REMINDER_PUSH_MIN_APP_VERSION).
export const DEFAULT_SCHEDULE_REMINDER_MIN_APP_VERSION = '2.1.0';
export const SCHEDULE_REMINDER_MIN_APP_VERSION_ENV = 'SCHEDULE_REMINDER_PUSH_MIN_APP_VERSION';

// Generic @mention template; it pushes only when the mention sits on a project
// task, which the metadata says. Other mention surfaces stay in-app.
const MENTION_TEMPLATE = 'user-mentioned';

// Workflow notifications push as ticket notifications when linked to a ticket,
// and as generic notifications otherwise.
const WORKFLOW_CUSTOM_TEMPLATE = 'workflow-custom';

interface InternalNotification {
  tenant: string;
  user_id: string;
  template_name: string;
  title: string;
  message: string;
  priority?: 'high' | 'normal' | 'low' | null;
  link?: string | null;
  metadata?: Record<string, unknown> | string | null;
}

type PushTarget =
  | { kind: 'ticket'; ticketId: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'generic'; link: string | null }
  | { kind: 'schedule'; entryId: string; workItemType: string | null; workItemId: string | null };

// Fallback for ticket notifications written before metadata carried the id.
const TICKET_LINK_RE = /\/msp\/tickets\/([0-9a-f-]{36})/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NUMERIC_IDENT_RE = /^\d+$/;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  return {
    major,
    minor,
    patch,
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;

  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ai = a[i];
    const bi = b[i];
    if (ai === bi) continue;

    const aNum = NUMERIC_IDENT_RE.test(ai);
    const bNum = NUMERIC_IDENT_RE.test(bi);
    if (aNum && bNum) {
      const aBig = BigInt(ai);
      const bBig = BigInt(bi);
      if (aBig !== bBig) return aBig < bBig ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return a.length - b.length;
}

/**
 * True when `appVersion` is a valid SemVer >= `minVersion`.
 * Fails closed (returns false) if either value is missing, blank, or invalid.
 */
export function meetsMinAppVersion(
  appVersion: string | null | undefined,
  minVersion: string,
): boolean {
  const current = parseSemver(appVersion);
  const minimum = parseSemver(minVersion);
  if (!current || !minimum) return false;

  if (current.major !== minimum.major) return current.major > minimum.major;
  if (current.minor !== minimum.minor) return current.minor > minimum.minor;
  if (current.patch !== minimum.patch) return current.patch > minimum.patch;
  return comparePrerelease(current.prerelease, minimum.prerelease) >= 0;
}

function getScheduleReminderMinAppVersion(): string {
  const configured = process.env[SCHEDULE_REMINDER_MIN_APP_VERSION_ENV];
  if (configured === undefined || configured.trim() === '') {
    return DEFAULT_SCHEDULE_REMINDER_MIN_APP_VERSION;
  }
  return configured.trim();
}

function extractTicketIdFromLink(link: string | null | undefined): string | undefined {
  if (!link) return undefined;
  const match = link.match(TICKET_LINK_RE);
  return match?.[1];
}

/** The row comes back with jsonb parsed; older callers may still hand over the string. */
function parseMetadata(raw: InternalNotification['metadata']): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return raw;
}

function metadataId(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' && UUID_RE.test(value) ? value.toLowerCase() : undefined;
}

function resolveTicketId(metadata: Record<string, unknown>, link: string | null | undefined): string | undefined {
  // SLA notifications stamp snake_case `ticket_id`, while ticket subscribers stamp camelCase `ticketId`.
  return metadataId(metadata, 'ticketId') ?? metadataId(metadata, 'ticket_id') ?? extractTicketIdFromLink(link);
}

/**
 * What a notification should open on the phone, or null when it is not a push
 * surface. Ids come from the notification metadata; the ticket link regex is
 * kept only for rows that predate metadata ids.
 */
export function resolvePushTarget(notification: Pick<InternalNotification, 'template_name' | 'link' | 'metadata'>): PushTarget | null {
  const metadata = parseMetadata(notification.metadata);
  const taskId = metadataId(metadata, 'taskId');

  if (SCHEDULE_PUSH_TEMPLATES.has(notification.template_name)) {
    const entryId = metadataId(metadata, 'entryId') ?? '';
    const rawWorkItemType = metadata.workItemType;
    const workItemType =
      typeof rawWorkItemType === 'string' && rawWorkItemType.trim().length > 0
        ? rawWorkItemType.trim()
        : null;
    const workItemId = metadataId(metadata, 'workItemId') ?? null;
    return { kind: 'schedule', entryId, workItemType, workItemId };
  }
  if (TASK_PUSH_TEMPLATES.has(notification.template_name)) {
    return { kind: 'task', taskId: taskId ?? '' };
  }
  if (notification.template_name === MENTION_TEMPLATE) {
    return taskId ? { kind: 'task', taskId } : null;
  }
  if (TICKET_PUSH_TEMPLATES.has(notification.template_name)) {
    const ticketId = resolveTicketId(metadata, notification.link) ?? '';
    return { kind: 'ticket', ticketId };
  }
  if (notification.template_name === WORKFLOW_CUSTOM_TEMPLATE) {
    const ticketId = resolveTicketId(metadata, notification.link);
    if (ticketId) {
      return { kind: 'ticket', ticketId };
    }
    return { kind: 'generic', link: notification.link ?? null };
  }
  return null;
}

/**
 * Fire-and-forget push notification for a created internal notification.
 * Sends for ticket, SLA, workflow, project-task, and schedule-reminder templates.
 * Looks up the user's active mobile push tokens and sends via Expo Push Service.
 */
export async function triggerPushForNotification(
  notification: InternalNotification,
): Promise<void> {
  const target = resolvePushTarget(notification);
  if (!target) return;
  if (await isTenantSuspended(await getConnection(notification.tenant), notification.tenant)) return;

  const tokens = await getActivePushTokensForUser(
    notification.tenant,
    notification.user_id,
  );

  if (tokens.length === 0) {
    logger.info('[PushDispatcher] No active push tokens for user; skipping', {
      template: notification.template_name,
      userId: notification.user_id,
      tenant: notification.tenant,
    });
    return;
  }

  // Each device chooses the lowest priority it wants pushed (Settings →
  // "Push me for"). Below-threshold notifications still exist in-app.
  const priority = notification.priority ?? 'normal';
  const afterThreshold = tokens.filter((t) => meetsPushPriorityThreshold(priority, t.push_priority_threshold));
  const filteredByThreshold = tokens.length - afterThreshold.length;

  const minAppVersion = target.kind === 'schedule' ? getScheduleReminderMinAppVersion() : null;
  const eligible =
    minAppVersion !== null
      ? afterThreshold.filter((t) => meetsMinAppVersion(t.app_version, minAppVersion))
      : afterThreshold;
  const filteredByVersion = afterThreshold.length - eligible.length;

  if (eligible.length === 0) {
    logger.info('[PushDispatcher] All devices filtered out; skipping', {
      template: notification.template_name,
      target: target.kind,
      userId: notification.user_id,
      tenant: notification.tenant,
      priority,
      deviceCount: tokens.length,
      filteredByThreshold,
      filteredByVersion,
      ...(minAppVersion !== null ? { minAppVersion } : {}),
    });
    return;
  }

  const messages = eligible.map((t) => {
    if (target.kind === 'schedule') {
      return buildScheduleReminderPushMessage({
        expoPushToken: t.expo_push_token,
        title: notification.title,
        body: notification.message,
        entryId: target.entryId,
        workItemType: target.workItemType,
        workItemId: target.workItemId,
        tenant: notification.tenant,
        priority,
      });
    }
    if (target.kind === 'task') {
      return buildTaskPushMessage({
        expoPushToken: t.expo_push_token,
        title: notification.title,
        body: notification.message,
        taskId: target.taskId,
        tenant: notification.tenant,
        priority,
      });
    }
    if (target.kind === 'generic') {
      return buildGenericPushMessage({
        expoPushToken: t.expo_push_token,
        title: notification.title,
        body: notification.message,
        tenant: notification.tenant,
        priority,
        link: target.link,
      });
    }
    return buildTicketPushMessage({
      expoPushToken: t.expo_push_token,
      title: notification.title,
      body: notification.message,
      ticketId: target.ticketId,
      tenant: notification.tenant,
      priority,
    });
  });

  await sendPushNotifications(messages, notification.tenant);

  logger.info('[PushDispatcher] Sent push notifications', {
    template: notification.template_name,
    target: target.kind,
    userId: notification.user_id,
    tenant: notification.tenant,
    priority,
    deviceCount: eligible.length,
    filteredByThreshold,
    ...(minAppVersion !== null ? { filteredByVersion, minAppVersion } : {}),
  });
}
