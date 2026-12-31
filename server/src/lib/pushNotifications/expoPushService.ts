import Expo, { type ExpoPushMessage, type ExpoPushTicket } from 'expo-server-sdk';
import logger from '@alga-psa/core/logger';
import { deactivateInvalidTokens } from './pushTokenService';

const expo = new Expo();

export type PushPriority = 'high' | 'normal' | 'low';

export interface TicketPushParams {
  expoPushToken: string;
  title: string;
  body: string;
  ticketId: string;
  tenant: string;
  /** Configured in-app notification priority (high|normal|low). */
  priority?: PushPriority;
}

/**
 * OS delivery per configured priority (mobile task 35.9.2). The mobile app
 * creates the matching Android channels at startup so users can tune sound
 * and vibration per level in system settings; iOS uses interruption levels.
 */
export const PUSH_PRIORITY_DELIVERY: Record<PushPriority, {
  priority: 'high' | 'normal';
  interruptionLevel: 'time-sensitive' | 'active' | 'passive';
  channelId: string;
  sound: 'default' | null;
}> = {
  high: { priority: 'high', interruptionLevel: 'time-sensitive', channelId: 'alga-priority-high', sound: 'default' },
  normal: { priority: 'high', interruptionLevel: 'active', channelId: 'alga-priority-normal', sound: 'default' },
  low: { priority: 'normal', interruptionLevel: 'passive', channelId: 'alga-priority-low', sound: null },
};

export interface TaskPushParams {
  expoPushToken: string;
  title: string;
  body: string;
  taskId: string;
  tenant: string;
  priority?: PushPriority;
}

export interface GenericPushParams {
  expoPushToken: string;
  title: string;
  body: string;
  tenant: string;
  priority?: PushPriority;
  link?: string | null;
}

export interface ScheduleReminderPushParams {
  expoPushToken: string;
  title: string;
  body: string;
  entryId: string;
  workItemType: string | null;
  workItemId: string | null;
  tenant: string;
  priority?: PushPriority;
}

function buildPushMessage(params: {
  expoPushToken: string;
  title: string;
  body: string;
  priority?: PushPriority;
  data: Record<string, unknown>;
}): ExpoPushMessage {
  const priority = params.priority ?? 'normal';
  const delivery = PUSH_PRIORITY_DELIVERY[priority];
  return {
    to: params.expoPushToken,
    sound: delivery.sound,
    title: params.title,
    body: params.body,
    // Payload metadata so the mobile app can route the tap and render/sort by priority.
    data: { ...params.data, priority },
    priority: delivery.priority,
    interruptionLevel: delivery.interruptionLevel,
    channelId: delivery.channelId,
  };
}

export function buildTicketPushMessage(params: TicketPushParams): ExpoPushMessage {
  return buildPushMessage({
    ...params,
    data: { ticketId: params.ticketId, url: `alga://ticket/${params.ticketId}` },
  });
}

/** Opens the task screen in the app; the deep-link layer accepts alga://project-task/{uuid}. */
export function buildTaskPushMessage(params: TaskPushParams): ExpoPushMessage {
  return buildPushMessage({
    ...params,
    data: { taskId: params.taskId, url: `alga://project-task/${params.taskId}` },
  });
}

/**
 * Push message for non-ticket/non-task notifications (e.g., unlinked workflow-custom).
 * Omits ticketId/taskId so mobile notificationRouting opens the app cleanly without
 * navigating to a missing entity screen.
 */
export function buildGenericPushMessage(params: GenericPushParams): ExpoPushMessage {
  const data: Record<string, unknown> = { kind: 'generic' };
  const trimmedLink = params.link?.trim();
  if (trimmedLink) {
    data.link = trimmedLink;
  }
  return buildPushMessage({
    ...params,
    data,
  });
}

/**
 * Routes taps through the mobile schedule-reminder handler. Top-level `ticketId`
 * and `taskId` keys are intentionally omitted so the foreground listener toasts
 * instead of auto-navigating on arrival.
 */
export function buildScheduleReminderPushMessage(params: ScheduleReminderPushParams): ExpoPushMessage {
  return buildPushMessage({
    expoPushToken: params.expoPushToken,
    title: params.title,
    body: params.body,
    priority: params.priority,
    data: {
      kind: 'schedule-reminder',
      entryId: params.entryId,
      workItemType: params.workItemType,
      workItemId: params.workItemId,
      url: 'alga://schedule',
    },
  });
}

export interface PushSendResult {
  to: string;
  status: 'ok' | 'error';
  error?: string | null;
}

export function buildTestPushMessage(expoPushToken: string, serverHost: string): ExpoPushMessage {
  return {
    to: expoPushToken,
    sound: 'default' as const,
    title: 'AlgaPSA test notification',
    body: `Push notifications from ${serverHost} are working.`,
    data: { kind: 'push-test', priority: 'normal' },
    priority: 'high' as const,
    interruptionLevel: 'active' as const,
    channelId: PUSH_PRIORITY_DELIVERY.normal.channelId,
  };
}

export async function sendPushNotifications(
  messages: ExpoPushMessage[],
  tenant: string,
): Promise<PushSendResult[]> {
  const results: PushSendResult[] = [];
  const valid = messages.filter((m) => {
    const ok = Expo.isExpoPushToken(m.to as string);
    if (!ok) results.push({ to: String(m.to), status: 'error', error: 'InvalidExpoPushToken' });
    return ok;
  });
  if (valid.length === 0) return results;

  const chunks = expo.chunkPushNotifications(valid);
  const invalidTokens: string[] = [];

  for (const chunk of chunks) {
    try {
      const tickets: ExpoPushTicket[] = await expo.sendPushNotificationsAsync(chunk);

      for (let i = 0; i < tickets.length; i++) {
        const ticket = tickets[i];
        if (ticket.status === 'error') {
          logger.warn('[ExpoPush] Send error', {
            token: chunk[i].to,
            error: ticket.message,
            details: ticket.details,
          });
          results.push({ to: chunk[i].to as string, status: 'error', error: ticket.details?.error ?? ticket.message ?? 'error' });
          if (ticket.details?.error === 'DeviceNotRegistered') {
            invalidTokens.push(chunk[i].to as string);
          }
        } else {
          results.push({ to: chunk[i].to as string, status: 'ok' });
        }
      }
    } catch (err) {
      // Typically the server cannot reach exp.host (egress blocked, proxy,
      // DNS); the message names it so a support bundle shows the cause.
      const message = err instanceof Error ? err.message : String(err);
      logger.error('[ExpoPush] Failed to send chunk', { err, message });
      for (const m of chunk) results.push({ to: m.to as string, status: 'error', error: `ExpoUnreachable: ${message}` });
    }
  }

  if (invalidTokens.length > 0) {
    await deactivateInvalidTokens(tenant, invalidTokens).catch((err) =>
      logger.error('[ExpoPush] Failed to deactivate invalid tokens', { err }),
    );
  }

  return results;
}
