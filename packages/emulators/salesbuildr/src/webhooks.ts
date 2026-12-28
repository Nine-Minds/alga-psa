import type {
  SalesbuildrDelivery,
  SalesbuildrEmulatorCore,
  SalesbuildrEvent,
  SalesbuildrEventType,
  SalesbuildrRecord,
  SalesbuildrResource,
  SalesbuildrWebhookEndpoint,
} from './core';
import { present } from './present';

const RESPONSE_EXCERPT = 500;

/** One POST with the endpoint's own headers. Salesbuildr adds no signature. */
async function deliverTo(core: SalesbuildrEmulatorCore, webhook: SalesbuildrWebhookEndpoint, event: SalesbuildrEvent, attempt: number): Promise<SalesbuildrDelivery> {
  if (core.dropDeliveries > 0) {
    core.dropDeliveries -= 1;
    return core.recordDelivery(webhook, event, attempt, { status: 0, outcome: 'dropped', response: '' });
  }
  let result: Pick<SalesbuildrDelivery, 'status' | 'outcome' | 'response'>;
  try {
    const response = await fetch(webhook.url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...webhook.headers }, body: JSON.stringify(event),
      redirect: 'manual', signal: AbortSignal.timeout(webhook.timeout),
    });
    result = { status: response.status, outcome: response.ok ? 'delivered' : 'refused', response: (await response.text()).slice(0, RESPONSE_EXCERPT) };
  } catch (error) {
    result = { status: 0, outcome: 'refused', response: error instanceof Error ? error.message : String(error) };
  }
  core.env.log('salesbuildr webhook delivery', { webhookId: webhook.id, event: event.event, eventId: event.eventId, attempt, status: result.status });
  return core.recordDelivery(webhook, event, attempt, result);
}

/** Records an event about a record and sends it to every endpoint subscribed to it. */
export async function sendEvent(
  core: SalesbuildrEmulatorCore, type: SalesbuildrEventType, resource: SalesbuildrResource, record: SalesbuildrRecord, metadata: Record<string, unknown> = {},
): Promise<SalesbuildrDelivery[]> {
  const event = core.emit(type, { [resource]: present(core, resource, record) }, { [`${resource}Id`]: record.id, ...metadata });
  return deliver(core, event);
}

/** Sends a recorded event again, with the same event id. */
export async function deliver(core: SalesbuildrEmulatorCore, event: SalesbuildrEvent): Promise<SalesbuildrDelivery[]> {
  const deliveries: SalesbuildrDelivery[] = [];
  for (const webhook of [...core.webhooks.values()]) {
    if (webhook.isActive && webhook.subscribedEvents.includes(event.event)) deliveries.push(await deliverTo(core, webhook, event, 1));
  }
  return deliveries;
}

export async function flushDueRetries(core: SalesbuildrEmulatorCore): Promise<SalesbuildrDelivery[]> {
  const deliveries: SalesbuildrDelivery[] = [];
  for (const retry of core.takeDueRetries()) {
    const webhook = core.webhooks.get(retry.webhookId);
    const event = core.events.get(retry.eventId);
    if (webhook?.isActive && event) deliveries.push(await deliverTo(core, webhook, event, retry.attempt));
  }
  return deliveries;
}

/** Sends due retries as wall or virtual time passes. Never holds the process open. */
export function startRetryPump(core: SalesbuildrEmulatorCore, intervalMs = 250): void {
  let running = false;
  const timer = setInterval(() => {
    if (running || core.pendingRetries.length === 0) return;
    running = true;
    void flushDueRetries(core).finally(() => { running = false; });
  }, intervalMs);
  timer.unref?.();
}
