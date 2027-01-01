/**
 * When a ticket linked to active RMM alerts is closed, reset those alerts in
 * the RMM (per the matched rule's resetAlertOnTicketClose, default true).
 * Outbound failures are logged and stamped on the alert; they never affect
 * the ticket close, which has already committed by the time this runs.
 */

import logger from '@alga-psa/core/logger';
import {
  getRmmAlertOutboundAdapter,
  rmmAlertRuleActionsSchema,
  type RmmAlertOutboundAdapter,
} from '@alga-psa/shared/rmm/alerts';
import { isTenantSuspended, tenantDb } from '@alga-psa/db';
import { getConnection } from '../../db/db';
import { getEventBus } from '../index';
import {
  INBOUND_OUTBOX_EVENT_TYPES,
  withInboundOutboxDelivery,
  newInboundDeliveryOwner,
} from '@alga-psa/shared/services/email/inboundEmailConsumerDedupe';

/** Stable ledger consumer id for the RMM alert reset subscriber. */
const INBOUND_OUTBOX_RMM_ALERT_CONSUMER = 'rmm-alert-ticket-closed';

let isRegistered = false;

interface AlertResetRow {
  alert_id: string;
  external_alert_id: string;
  integration_id: string;
  matched_rule_id: string | null;
  provider: string;
}

export async function registerRmmAlertTicketClosedSubscriber(): Promise<void> {
  if (isRegistered) return;
  await getEventBus().subscribe('TICKET_CLOSED', handleTicketClosed, { subscriberId: 'rmmAlertTicketClosed' });
  isRegistered = true;
  logger.info('[RmmAlertTicketClosedSubscriber] Registered');
}

export async function unregisterRmmAlertTicketClosedSubscriber(): Promise<void> {
  if (!isRegistered) return;
  await getEventBus().unsubscribe('TICKET_CLOSED', handleTicketClosed);
  isRegistered = false;
}

export async function handleTicketClosed(event: unknown): Promise<void> {
  const payload =
    typeof event === 'object' && event !== null && 'payload' in event
      ? ((event as { payload?: Record<string, unknown> }).payload ?? {})
      : {};
  const tenantId = typeof payload.tenantId === 'string' ? payload.tenantId : null;
  const ticketId = typeof payload.ticketId === 'string' ? payload.ticketId : null;
  if (!tenantId || !ticketId) return;

  const eventLike = {
    id: typeof event === 'object' && event !== null && 'id' in event ? String((event as { id?: unknown }).id ?? '') : '',
    eventType: 'TICKET_CLOSED',
    payload,
  };
  const isCandidate = INBOUND_OUTBOX_EVENT_TYPES.has(eventLike.eventType);
  if (isCandidate) {
    let knex: Awaited<ReturnType<typeof getConnection>> | undefined;
    try {
      knex = await getConnection(tenantId);
    } catch (error) {
      // Ledger outage fails open: fall through to the normal delivery path so
      // a transient DB error never suppresses the alert reset.
      logger.warn('[RmmAlertTicketClosedSubscriber] Delivery gate unavailable; delivering normally', {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (knex) {
      const outcome = await withInboundOutboxDelivery({
        event: eventLike,
        consumer: INBOUND_OUTBOX_RMM_ALERT_CONSUMER,
        db: knex,
        owner: newInboundDeliveryOwner(),
        effect: () => dispatchRmmAlertReset(tenantId, ticketId, knex),
      });
      if (outcome.status === 'skipped') {
        logger.info('[RmmAlertTicketClosedSubscriber] Skipping already-delivered inbound outbox event', {
          eventId: eventLike.id,
          tenantId,
          consumer: INBOUND_OUTBOX_RMM_ALERT_CONSUMER,
        });
      } else if (outcome.status === 'failed') {
        logger.warn('[RmmAlertTicketClosedSubscriber] Inbound outbox delivery failed; recovery will retry', {
          eventId: eventLike.id,
          tenantId,
          consumer: INBOUND_OUTBOX_RMM_ALERT_CONSUMER,
        });
      }
      return;
    }
  }

  try {
    const knex = await getConnection(tenantId);
    await dispatchRmmAlertReset(tenantId, ticketId, knex);
  } catch (error) {
    logger.error('[RmmAlertTicketClosedSubscriber] Failed handling TICKET_CLOSED', {
      tenantId,
      ticketId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function dispatchRmmAlertReset(
  tenantId: string,
  ticketId: string,
  knex: Awaited<ReturnType<typeof getConnection>>
): Promise<void> {
  if (await isTenantSuspended(knex, tenantId)) return;
  const db = tenantDb(knex, tenantId);

  const alertsQuery = db.table('rmm_alerts as a')
    .andWhere('a.ticket_id', ticketId)
    .whereIn('a.status', ['active', 'acknowledged'])
    .select(
      'a.alert_id as alert_id',
      'a.external_alert_id as external_alert_id',
      'a.integration_id as integration_id',
      'a.matched_rule_id as matched_rule_id',
      'i.provider as provider'
    );
  db.tenantJoin(alertsQuery, 'rmm_integrations as i', 'i.integration_id', 'a.integration_id');
  const alerts = (await alertsQuery) as unknown as AlertResetRow[];
  if (alerts.length === 0) return;

  for (const alert of alerts) {
    const shouldReset = await resetEnabledForAlert(knex, tenantId, alert.matched_rule_id);
    if (!shouldReset) continue;

    const adapter = await resolveAdapter(alert.provider);
    if (!adapter) continue;
    if (
      adapter.isResetEnabled &&
      !(await adapter.isResetEnabled({ tenantId, integrationId: alert.integration_id }))
    ) {
      continue;
    }

    const now = new Date().toISOString();
    try {
      await adapter.resetAlert({
        tenantId,
        integrationId: alert.integration_id,
        externalAlertId: alert.external_alert_id,
      });
      await db.table('rmm_alerts')
        .where({ alert_id: alert.alert_id })
        .update({ status: 'resolved', resolved_at: now, updated_at: now });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn('[RmmAlertTicketClosedSubscriber] Outbound alert reset failed', {
        tenantId,
        alertId: alert.alert_id,
        provider: alert.provider,
        error: message,
      });
      await db.table('rmm_alerts')
        .where({ alert_id: alert.alert_id })
        .update({
          metadata: knex.raw('metadata || ?::jsonb', [
            JSON.stringify({ outbound_reset_error: message, outbound_reset_failed_at: now }),
          ]),
          updated_at: now,
        });
    }
  }
}

/** Manually linked alerts (no rule) default to resetting, same as the rule default. */
async function resetEnabledForAlert(
  knex: Awaited<ReturnType<typeof getConnection>>,
  tenantId: string,
  matchedRuleId: string | null
): Promise<boolean> {
  if (!matchedRuleId) return true;
  const rule = await tenantDb(knex, tenantId).table('rmm_alert_rules')
    .where({ rule_id: matchedRuleId })
    .first('actions');
  if (!rule) return true;
  const parsed = rmmAlertRuleActionsSchema.safeParse(
    typeof rule.actions === 'string' ? JSON.parse(rule.actions) : rule.actions ?? {}
  );
  return parsed.success ? parsed.data.resetAlertOnTicketClose : true;
}

/**
 * CE-safe adapter resolution: explicit registrations win; the NinjaOne, Level
 * and Datto adapters load lazily from the EE tree and are absent in CE builds.
 */
async function resolveAdapter(provider: string): Promise<RmmAlertOutboundAdapter | undefined> {
  const registered = getRmmAlertOutboundAdapter(provider);
  if (registered) return registered;
  // LEVERAGE: pattern rmm-outbound-adapter-resolution — per-provider lazy @enterprise import + try/catch; a provider-keyed loader map would replace each branch
  if (provider === 'ninjaone') {
    try {
      // Resolves to the real adapter in EE builds and a CE stub exporting
      // undefined otherwise.
      const mod = await import('@enterprise/lib/integrations/ninjaone/alerts/outboundAdapter');
      return mod.ninjaOneAlertOutboundAdapter ?? undefined;
    } catch {
      return undefined;
    }
  }
  // LEVERAGE: pattern rmm-outbound-adapter-resolution — second occurrence of the same lazy-import branch
  if (provider === 'levelio') {
    try {
      const mod = await import('@enterprise/lib/integrations/levelio/alerts/outboundAdapter');
      return mod.levelIoAlertOutboundAdapter ?? undefined;
    } catch {
      return undefined;
    }
  }
  if (provider === 'datto') {
    try {
      const mod = await import('@enterprise/lib/integrations/datto/alertOutbound');
      return mod.dattoRmmAlertOutboundAdapter ?? undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
