/**
 * Registry-driven webhook subscriber shared by client, contact and
 * client_location.
 *
 * What an entity supplies is only its name; the internal -> public mapping,
 * the events to subscribe to and the entity-ID filter keys all come from
 * `eventRegistry.ts`, and the payload from `webhookEntityPayload.ts`.
 *
 * LEVERAGE: pattern entity-webhook-subscriber — the ticket (webhookSubscriber.ts) and project
 * (projectWebhookSubscriber.ts) subscribers repeat this resolve-subscribers / entity-ID filter / allowlist /
 * enqueue loop. They are not moved onto this layer: both hydrate payloads from the DB (comments, phases,
 * task counts) and the ticket one wraps delivery in the inbound-outbox dedupe ledger.
 */
import logger from '@alga-psa/core/logger';
import { getConnection } from '../../db/db';
import { getEventBus } from '../index';
import {
  getWebhookEventDefinition,
  internalToPublicMap,
  sourceEventsForEntity,
  type WebhookEntity,
} from '../../webhooks/eventRegistry';
import { applyPayloadAllowlist } from '../../webhooks/payloadFields';
import { matchesEventFilter } from '../../webhooks/eventFilter';
import { buildIdsOnlyPayload } from '../../webhooks/idsOnlyPayload';
import { WEBHOOK_TAGGED_TYPE_BY_ENTITY, fetchTagIdsForEntity, fetchTagTextsForEntity } from '../../webhooks/entityTags';
import { webhookModel } from '../../webhooks/webhookModel';
import { WebhookDeliveryQueue } from '../../webhooks/WebhookDeliveryQueue';
import {
  buildEntityWebhookPayload,
  type DomainEventPayload,
  type EntityWebhookEntity,
} from './webhook/webhookEntityPayload';

interface BusEvent {
  id: string;
  timestamp: string;
  eventType: string;
  payload: DomainEventPayload;
}

function toBusEvent(event: unknown): BusEvent | null {
  if (!event || typeof event !== 'object') return null;
  const c = event as Partial<BusEvent>;
  if (
    typeof c.id !== 'string' ||
    typeof c.timestamp !== 'string' ||
    typeof c.eventType !== 'string' ||
    !c.payload ||
    typeof c.payload !== 'object' ||
    typeof c.payload.tenantId !== 'string'
  ) {
    return null;
  }
  return c as BusEvent;
}

export interface HydratedEntityWebhookData {
  /** Default/non-opt-in fields merged into the payload when absent from the domain event. */
  baseFields?: Record<string, unknown>;
  /** Opt-in-only fields merged ONLY when a subscriber's explicit allowlist selects them. */
  optInFields?: Record<string, unknown>;
}

export interface CreateEntityWebhookSubscriberOptions {
  /**
   * Optional per-event hydration hook (memoized once per event, invoked only
   * when at least one active subscriber listens for the public event).
   */
  hydrate?: (
    tenantId: string,
    internalEvent: string,
    rawData: Record<string, unknown>,
  ) => Promise<HydratedEntityWebhookData | null>;
}

export interface EntityWebhookSubscriber {
  readonly entity: EntityWebhookEntity;
  /** Internal event types this subscriber listens to (derived from the registry). */
  readonly internalEvents: readonly string[];
  /** Internal -> public mapping this subscriber applies (derived from the registry). */
  readonly internalToPublic: Readonly<Record<string, readonly string[]>>;
  register(): Promise<void>;
  unregister(): Promise<void>;
  handle(event: unknown): Promise<void>;
}

export function createEntityWebhookSubscriber(
  entity: EntityWebhookEntity,
  label: string,
  options?: CreateEntityWebhookSubscriberOptions,
): EntityWebhookSubscriber {
  const internalToPublic = internalToPublicMap(entity as WebhookEntity);
  const internalEvents = sourceEventsForEntity(entity as WebhookEntity);
  const subscriberId = `webhook-${entity}`;
  // client_location and quote are not taggable, so an `event_filter.tags`
  // filter resolves to an empty set for them and never delivers.
  const taggedType = WEBHOOK_TAGGED_TYPE_BY_ENTITY[entity as keyof typeof WEBHOOK_TAGGED_TYPE_BY_ENTITY];
  let isRegistered = false;

  async function handle(event: unknown): Promise<void> {
    const rawEventType =
      typeof event === 'object' && event !== null && 'eventType' in event
        ? String((event as { eventType?: unknown }).eventType)
        : 'unknown';
    try {
      const busEvent = toBusEvent(event);
      if (!busEvent) return;
      const publicEvents = internalToPublic[busEvent.eventType];
      if (!publicEvents || publicEvents.length === 0) return;

      const tenantId = busEvent.payload.tenantId;

      // These payloads carry no tag snapshot. Resolved at most once per event,
      // only when a surviving subscriber actually has a `tags` filter.
      let tagsPromise: Promise<readonly string[]> | null = null;
      let tagIdsPromise: Promise<readonly string[]> | null = null;
      const resolveTagsForFilter = (entityId: string | undefined): Promise<readonly string[]> => {
        if (!taggedType || typeof entityId !== 'string' || entityId.length === 0) {
          return Promise.resolve([]);
        }
        tagsPromise ??= (async () =>
          fetchTagTextsForEntity(await getConnection(tenantId), tenantId, entityId, taggedType))();
        return tagsPromise;
      };

      let hydratedPromise: Promise<HydratedEntityWebhookData | null> | null = null;
      const hydrateOnce = (rawData: Record<string, unknown>): Promise<HydratedEntityWebhookData | null> => {
        if (!options?.hydrate) return Promise.resolve(null);
        hydratedPromise ??= options.hydrate(tenantId, busEvent.eventType, rawData);
        return hydratedPromise;
      };

      for (const publicEventType of publicEvents) {
        const rawData = buildEntityWebhookPayload(entity, busEvent.eventType, publicEventType, busEvent.payload);
        if (!rawData) continue;

        const subscribers = await webhookModel.listForEventType(tenantId, publicEventType);
        if (subscribers.length === 0) continue;

        const hydrated = await hydrateOnce(rawData);
        const data: Record<string, unknown> = { ...rawData };
        if (hydrated?.baseFields) {
          for (const [key, value] of Object.entries(hydrated.baseFields)) {
            if (data[key] === undefined && value !== undefined) {
              data[key] = value;
            }
          }
        }

        const definition = getWebhookEventDefinition(publicEventType);
        const candidateIds = (definition?.entityIdKeys ?? []).map((key) => data[key] as string | undefined);

        for (const subscriber of subscribers) {
          // Filters run against the base payload (before per-subscriber allowlist and opt-in fields).
          const matches = await matchesEventFilter(subscriber.eventFilter, {
            entityType: entity,
            candidateIds,
            payload: data,
            getTags: () => resolveTagsForFilter(candidateIds[0]),
            getTagIds: async () => {
              const id = candidateIds[0];
              if (!id || !taggedType) return [];
              tagIdsPromise ??= getConnection(tenantId).then((db) => fetchTagIdsForEntity(db, tenantId, id, taggedType));
              return tagIdsPromise;
            },
          });
          if (!matches) continue;

          const perEntity = subscriber.payloadFields?.[entity];
          const allowlist = perEntity === undefined || perEntity === null ? null : perEntity;

          let payloadForProjection = data;
          if (Array.isArray(allowlist) && hydrated?.optInFields) {
            const requested = new Set(allowlist);
            const hasOptIn = Object.keys(hydrated.optInFields).some((key) => requested.has(key));
            if (hasOptIn) {
              payloadForProjection = { ...data, ...hydrated.optInFields };
            }
          }

          await WebhookDeliveryQueue.getInstance().enqueue({
            webhookId: subscriber.webhookId,
            eventId: busEvent.id,
            eventType: publicEventType,
            occurredAt: busEvent.timestamp,
            tenantId,
            payload: subscriber.payloadMode === 'ids_only'
              ? buildIdsOnlyPayload(publicEventType, data)
              : applyPayloadAllowlist(entity, payloadForProjection, allowlist),
            attempt: 1,
            deliverAt: Date.now(),
          });
        }
      }
    } catch (error) {
      logger.error(`[${label}] Failed to handle ${entity} event`, {
        error: error instanceof Error ? error.message : 'Unknown error',
        eventType: rawEventType,
      });
    }
  }

  return {
    entity,
    internalEvents,
    internalToPublic,
    handle,
    async register() {
      if (isRegistered) return;
      for (const eventType of internalEvents) {
        await getEventBus().subscribe(eventType as never, handle, { subscriberId });
      }
      isRegistered = true;
      logger.info(`[${label}] Registered webhook ${entity} event handlers`);
    },
    async unregister() {
      if (!isRegistered) return;
      for (const eventType of internalEvents) {
        await getEventBus().unsubscribe(eventType as never, handle);
      }
      isRegistered = false;
      logger.info(`[${label}] Unregistered webhook ${entity} event handlers`);
    },
  };
}
