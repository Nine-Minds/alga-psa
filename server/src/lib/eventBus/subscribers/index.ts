import { isEnterpriseEdition } from '../../features';
import { registerTicketEmailSubscriber, unregisterTicketEmailSubscriber } from './ticketEmailSubscriber';
import { registerTicketListChangeSubscriber, unregisterTicketListChangeSubscriber } from './ticketListChangeSubscriber';
import { registerProjectEmailSubscriber, unregisterProjectEmailSubscriber } from './projectEmailSubscriber';
import { registerAssetEmailSubscriber, unregisterAssetEmailSubscriber } from './assetEmailSubscriber';
import { registerSurveySubscriber, unregisterSurveySubscriber } from './surveySubscriber';
import { registerCalendarSyncSubscriber, unregisterCalendarSyncSubscriber } from './calendarSyncSubscriber';
import { registerInternalNotificationSubscriber, unregisterInternalNotificationSubscriber } from './internalNotificationSubscriber';
import { registerSlaSubscriber, unregisterSlaSubscriber } from './slaSubscriber';
import { registerSlaNotificationSubscriber, unregisterSlaNotificationSubscriber } from './slaNotificationSubscriber';
import { registerCreditExpiringSubscriber, unregisterCreditExpiringSubscriber } from './creditExpiringSubscriber';
import {
  registerPrepaidBalanceAlertSubscriber,
  unregisterPrepaidBalanceAlertSubscriber,
} from './prepaidBalanceAlertSubscriber';
import {
  registerPaymentConfirmationSubscriber,
  unregisterPaymentConfirmationSubscriber,
} from './paymentConfirmationSubscriber';
import { registerHourBlockExpiringSubscriber, unregisterHourBlockExpiringSubscriber } from './hourBlockExpiringSubscriber';
import { registerTicketAutoCloseWarningSubscriber, unregisterTicketAutoCloseWarningSubscriber } from './ticketAutoCloseWarningSubscriber';
import { registerWebhookSubscriber, unregisterWebhookSubscriber } from './webhookSubscriber';
import { registerSearchIndexSubscriber, unregisterSearchIndexSubscriber } from './searchIndexSubscriber';
import { registerInventoryNotificationSubscriber, unregisterInventoryNotificationSubscriber } from './inventoryNotificationSubscriber';
import { registerProjectWebhookSubscriber, unregisterProjectWebhookSubscriber } from './projectWebhookSubscriber';
import { registerRmmAlertTicketClosedSubscriber, unregisterRmmAlertTicketClosedSubscriber } from './rmmAlertTicketClosedSubscriber';
import { registerRmmAlertNotificationSubscriber, unregisterRmmAlertNotificationSubscriber } from './rmmAlertNotificationSubscriber';
import { registerMaintenanceJobSubscriber, unregisterMaintenanceJobSubscriber } from './maintenanceJobSubscriber';
import {
  registerInboundAuthPauseNotificationSubscriber,
  unregisterInboundAuthPauseNotificationSubscriber,
} from './inboundAuthPauseNotificationSubscriber';
import {
  registerInboundQuarantineNotificationSubscriber,
  unregisterInboundQuarantineNotificationSubscriber,
} from './inboundQuarantineNotificationSubscriber';
import {
  registerWorkflowInAppNotificationSubscriber,
  unregisterWorkflowInAppNotificationSubscriber,
} from './workflowInAppNotificationSubscriber';
import {
  registerProjectBillingPaymentStatusSubscriber,
  unregisterProjectBillingPaymentStatusSubscriber,
} from './projectBillingPaymentStatusSubscriber';
import { registerCoManagedRoutingSubscriber, unregisterCoManagedRoutingSubscriber } from './coManagedRoutingSubscriber';
import { registerCoManagedSeatHandoffNotifications, unregisterCoManagedSeatHandoffNotifications } from '../../notifications/coManagedSeatNotifications';
import {
  registerBoardUnassignedEscalationSubscriber,
  unregisterBoardUnassignedEscalationSubscriber,
} from '../../notifications/boardUnassignedEscalationSweep';
import { ENTITY_WEBHOOK_SUBSCRIBERS } from './entityWebhookSubscribers';
import { registerThreecxPhonebookSubscriber, unregisterThreecxPhonebookSubscriber } from './threecxPhonebookSubscriber';

type SubscriberRegistration = {
  name: string;
  register: () => Promise<void>;
};

const REGISTRATIONS: SubscriberRegistration[] = [
  { name: 'ticketEmail', register: registerTicketEmailSubscriber },
  { name: 'ticketListChange', register: registerTicketListChangeSubscriber },
  { name: 'projectEmail', register: registerProjectEmailSubscriber },
  { name: 'assetEmail', register: registerAssetEmailSubscriber },
  { name: 'survey', register: registerSurveySubscriber },
  { name: 'calendarSync', register: registerCalendarSyncSubscriber },
  { name: 'internalNotification', register: registerInternalNotificationSubscriber },
  { name: 'sla', register: registerSlaSubscriber },
  { name: 'slaNotification', register: registerSlaNotificationSubscriber },
  { name: 'creditExpiring', register: registerCreditExpiringSubscriber },
  { name: 'prepaidBalanceAlert', register: registerPrepaidBalanceAlertSubscriber },
  { name: 'paymentConfirmation', register: registerPaymentConfirmationSubscriber },
  { name: 'hourBlockExpiring', register: registerHourBlockExpiringSubscriber },
  { name: 'ticketAutoCloseWarning', register: registerTicketAutoCloseWarningSubscriber },
  { name: 'webhook', register: registerWebhookSubscriber },
  { name: 'mcpEvents', register: async () => {
    if (isEnterpriseEdition()) await (await import('@product/mcp/entry')).registerMcpEvents();
  } },
  { name: 'searchIndex', register: registerSearchIndexSubscriber },
  { name: 'inventoryNotification', register: registerInventoryNotificationSubscriber },
  { name: 'projectWebhook', register: registerProjectWebhookSubscriber },
  { name: 'rmmAlertTicketClosed', register: registerRmmAlertTicketClosedSubscriber },
  { name: 'rmmAlertNotification', register: registerRmmAlertNotificationSubscriber },
  { name: 'maintenanceJob', register: registerMaintenanceJobSubscriber },
  { name: 'inboundAuthPauseNotification', register: registerInboundAuthPauseNotificationSubscriber },
  { name: 'inboundQuarantineNotification', register: registerInboundQuarantineNotificationSubscriber },
  { name: 'workflowInAppNotification', register: registerWorkflowInAppNotificationSubscriber },
  { name: 'projectBillingPaymentStatus', register: registerProjectBillingPaymentStatusSubscriber },
  { name: 'threecxPhonebook', register: registerThreecxPhonebookSubscriber },
  { name: 'coManagedRouting', register: registerCoManagedRoutingSubscriber },
  // Not a bus subscription: listens for seat handoffs the command announces after commit.
  { name: 'coManagedSeatHandoff', register: registerCoManagedSeatHandoffNotifications },
  { name: 'boardUnassignedEscalation', register: registerBoardUnassignedEscalationSubscriber },
  // client / contact / client_location webhooks: one registry-driven subscriber per entity.
  ...ENTITY_WEBHOOK_SUBSCRIBERS.map((s) => ({ name: `webhook:${s.entity}`, register: () => s.register() })),
];

const UNREGISTRATIONS: SubscriberRegistration[] = [
  { name: 'ticketEmail', register: unregisterTicketEmailSubscriber },
  { name: 'ticketListChange', register: unregisterTicketListChangeSubscriber },
  { name: 'projectEmail', register: unregisterProjectEmailSubscriber },
  { name: 'assetEmail', register: unregisterAssetEmailSubscriber },
  { name: 'survey', register: unregisterSurveySubscriber },
  { name: 'calendarSync', register: unregisterCalendarSyncSubscriber },
  { name: 'internalNotification', register: unregisterInternalNotificationSubscriber },
  { name: 'sla', register: unregisterSlaSubscriber },
  { name: 'slaNotification', register: unregisterSlaNotificationSubscriber },
  { name: 'creditExpiring', register: unregisterCreditExpiringSubscriber },
  { name: 'prepaidBalanceAlert', register: unregisterPrepaidBalanceAlertSubscriber },
  { name: 'paymentConfirmation', register: unregisterPaymentConfirmationSubscriber },
  { name: 'hourBlockExpiring', register: unregisterHourBlockExpiringSubscriber },
  { name: 'ticketAutoCloseWarning', register: unregisterTicketAutoCloseWarningSubscriber },
  { name: 'maintenanceJob', register: unregisterMaintenanceJobSubscriber },
  { name: 'inboundAuthPauseNotification', register: unregisterInboundAuthPauseNotificationSubscriber },
  { name: 'inboundQuarantineNotification', register: unregisterInboundQuarantineNotificationSubscriber },
  { name: 'workflowInAppNotification', register: unregisterWorkflowInAppNotificationSubscriber },
  { name: 'webhook', register: unregisterWebhookSubscriber },
  { name: 'mcpEvents', register: async () => {
    if (isEnterpriseEdition()) await (await import('@product/mcp/entry')).unregisterMcpEvents();
  } },
  { name: 'searchIndex', register: unregisterSearchIndexSubscriber },
  { name: 'inventoryNotification', register: unregisterInventoryNotificationSubscriber },
  { name: 'projectWebhook', register: unregisterProjectWebhookSubscriber },
  { name: 'rmmAlertTicketClosed', register: unregisterRmmAlertTicketClosedSubscriber },
  { name: 'rmmAlertNotification', register: unregisterRmmAlertNotificationSubscriber },
  { name: 'projectBillingPaymentStatus', register: unregisterProjectBillingPaymentStatusSubscriber },
  { name: 'threecxPhonebook', register: unregisterThreecxPhonebookSubscriber },
  { name: 'coManagedRouting', register: unregisterCoManagedRoutingSubscriber },
  { name: 'coManagedSeatHandoff', register: unregisterCoManagedSeatHandoffNotifications },
  { name: 'boardUnassignedEscalation', register: unregisterBoardUnassignedEscalationSubscriber },
  ...ENTITY_WEBHOOK_SUBSCRIBERS.map((s) => ({ name: `webhook:${s.entity}`, register: () => s.unregister() })),
];

// Each subscriber registers in its own try/catch. A transient failure (e.g. a
// Redis hiccup hitting the first one) must not silently skip every subscriber
// after it — that left production servers running for weeks with broken event
// handling and zero alarm bell.
export async function registerAllSubscribers(): Promise<void> {
  const failures: Array<{ name: string; error: unknown }> = [];

  for (const { name, register } of REGISTRATIONS) {
    try {
      await register();
    } catch (error) {
      failures.push({ name, error });
      console.error(`Failed to register subscriber "${name}":`, error);
    }
  }

  if (failures.length > 0) {
    console.error(
      `[Subscribers] ${failures.length}/${REGISTRATIONS.length} subscriber registrations failed:`,
      failures.map((f) => f.name).join(', ')
    );
  }
}

export async function unregisterAllSubscribers(): Promise<void> {
  for (const { name, register: unregister } of UNREGISTRATIONS) {
    try {
      await unregister();
    } catch (error) {
      console.error(`Failed to unregister subscriber "${name}":`, error);
    }
  }
}
