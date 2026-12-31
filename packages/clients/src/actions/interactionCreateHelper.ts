// Internal server-side helpers. Callers must enforce auth/RBAC before invoking.
import { revalidatePath } from 'next/cache';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IInteraction, IScheduleEntry } from '@alga-psa/types';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildInteractionLoggedPayload, buildScheduleEntryCreatedPayload } from '@alga-psa/workflow-streams';
import ScheduleEntry from '@alga-psa/shared/models/scheduleEntry';
import {
  assertHumanWorkAssignee,
  assertHumanWorkOwner,
} from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import { HumanWorkOwnerRequiredError } from '@alga-psa/shared/lib/humanWork/HumanWorkOwnerRequiredError';
import { isLicensedUserType } from '@alga-psa/types';
import { assertRecordCreateAllowed } from '@alga-psa/authorization/recordCreateAuthorization';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import InteractionModel from '../models/interactions';

type InteractionInput = Partial<IInteraction> & {
  type_id: string;
  title: string;
  user_id: string;
};

export interface CreateInteractionRecordParams {
  tenant: string;
  trx: Knex.Transaction;
  interactionData: InteractionInput;
  /** The calling user. When the interaction owner is that user, ownership was defaulted to the caller. */
  user?: unknown;
}

export interface PublishInteractionSideEffectsParams {
  tenant: string;
  user?: unknown;
  interaction: IInteraction;
  /** Background jobs have no Next.js request cache. */
  revalidate?: boolean;
  changedFields?: string[];
}

export interface CreateInteractionWithSideEffectsParams extends CreateInteractionRecordParams {
  changedFields?: string[];
}

function maybeUserActor(user: any) {
  const userId = user?.user_id;
  if (typeof userId !== 'string' || !userId) return undefined;
  return { actorType: 'USER' as const, actorUserId: userId };
}

export async function getDefaultInteractionStatusId(trx: Knex.Transaction, tenant: string): Promise<string> {
  const defaultStatus = await tenantDb(trx, tenant).table('statuses')
    .where({
      is_default: true,
      status_type: 'interaction'
    })
    .first();

  if (defaultStatus && !defaultStatus.is_closed) {
    return defaultStatus.status_id;
  }

  // Tenants that cleared (or never repaired) the historically closed default would
  // otherwise log every interaction as already finished — fall back to the first open
  // status instead, exactly like the quick-add dialog does.
  const firstOpenStatus = await tenantDb(trx, tenant).table('statuses')
    .where({
      status_type: 'interaction',
      is_closed: false
    })
    .orderBy('order_number')
    .first();

  if (firstOpenStatus) {
    return firstOpenStatus.status_id;
  }

  // Preferring an open status must never become a hard stop: a tenant whose interaction
  // statuses are all closed still has to be able to log interactions, so honour the
  // configured default as a last resort — same order the quick-add dialog resolves in.
  if (defaultStatus) {
    return defaultStatus.status_id;
  }

  throw new Error('No default status found for interactions');
}

export async function publishInteractionSearchEvent(
  eventType: 'INTERACTION_CREATED' | 'INTERACTION_UPDATED' | 'INTERACTION_DELETED',
  tenant: string,
  interactionId: string,
  options: {
    clientId?: string | null;
    contactId?: string | null;
    userId?: string | null;
    changedFields?: string[];
  } = {},
): Promise<void> {
  try {
    await publishEvent({
      eventType,
      payload: {
        tenantId: tenant,
        interactionId,
        clientId: options.clientId ?? undefined,
        contactId: options.contactId ?? undefined,
        userId: options.userId ?? undefined,
        changedFields: options.changedFields,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (eventError) {
    console.error(`[interactionCreateHelper] Failed to publish ${eventType} search event:`, eventError);
  }
}

export async function createInteractionRecord({
  tenant,
  trx,
  interactionData,
  user,
}: CreateInteractionRecordParams): Promise<IInteraction> {
  if (!interactionData.user_id) {
    throw new Error('User ID is missing');
  }

  // Human-work guard: an interaction is owned by a licensed user. An owner defaulted to the
  // calling user fails with HumanWorkOwnerRequiredError; an explicit other owner is validated
  // as an assignee.
  if ((user as { user_id?: string } | undefined)?.user_id === interactionData.user_id) {
    await assertHumanWorkOwner(trx, tenant, interactionData.user_id, 'user_id');
  } else {
    await assertHumanWorkAssignee(trx, tenant, [interactionData.user_id], { kind: 'unscoped', surface: 'interaction' });
  }

  if (!interactionData.client_id && !interactionData.contact_name_id) {
    throw new Error('Either client_id or contact_name_id must be provided');
  }

  const status_id = interactionData.status_id || await getDefaultInteractionStatusId(trx, tenant);

  let resolvedClientId = interactionData.client_id;
  if (!resolvedClientId && interactionData.contact_name_id) {
    const contact = await tenantDb(trx, tenant).table('contacts')
      .where({ contact_name_id: interactionData.contact_name_id })
      .select('client_id')
      .first();
    resolvedClientId = contact?.client_id ?? null;
  }

  if (!resolvedClientId) {
    throw new Error('Interactions must be linked to a client');
  }

  // A signed-in caller may only log an interaction for a client in their scope. System callers pass no user.
  if (user) {
    await assertRecordCreateAllowed(trx, {
      tenant,
      user: user as SubjectUserInput,
      resourceType: 'interaction',
      record: { clientId: resolvedClientId, ownerUserId: interactionData.user_id },
    }, 'interaction');
  }

  const { interaction_id: _ignoredInteractionId, ...insertData } = interactionData;

  if (interactionData.opportunity_id) {
    const opportunity = await tenantDb(trx, tenant).table('opportunities')
      .where({ opportunity_id: interactionData.opportunity_id })
      .select('client_id')
      .first();
    if (!opportunity || opportunity.client_id !== resolvedClientId) {
      throw new Error('Opportunity not found for interaction client');
    }
  }

  const interaction = await InteractionModel.addInteraction({
    ...insertData,
    client_id: resolvedClientId,
    status_id,
    tenant,
    interaction_date: interactionData.interaction_date ?? new Date(),
  } as Omit<IInteraction, 'interaction_id'>, tenant, trx);

  if (interaction.opportunity_id) {
    const activityAt = interaction.interaction_date instanceof Date
      ? interaction.interaction_date.toISOString()
      : new Date(interaction.interaction_date).toISOString();
    await tenantDb(trx, tenant).table('opportunities')
      .where({ opportunity_id: interaction.opportunity_id })
      .update({ last_activity_at: activityAt, updated_at: new Date().toISOString() });
  }

  return interaction;
}

export async function publishInteractionCreatedSideEffects({
  tenant,
  user,
  interaction,
  revalidate = true,
  changedFields = ['title', 'notes', 'client_id', 'contact_name_id', 'ticket_id', 'opportunity_id'],
}: PublishInteractionSideEffectsParams): Promise<void> {
  const occurredAt =
    interaction.interaction_date instanceof Date
      ? interaction.interaction_date.toISOString()
      : new Date(interaction.interaction_date as any).toISOString();

  const interactionType =
    typeof (interaction as any).type_name === 'string' && (interaction as any).type_name
      ? String((interaction as any).type_name)
      : 'interaction';

  await publishWorkflowEvent({
    eventType: 'INTERACTION_LOGGED',
    payload: buildInteractionLoggedPayload({
      interactionId: interaction.interaction_id,
      clientId: interaction.client_id as string,
      ...(interaction.contact_name_id ? { contactId: interaction.contact_name_id } : {}),
      interactionType,
      interactionOccurredAt: occurredAt,
      loggedByUserId: interaction.user_id,
      ...(typeof interaction.title === 'string' && interaction.title ? { subject: interaction.title } : {}),
      ...(typeof (interaction as any).status_name === 'string' && (interaction as any).status_name
        ? { outcome: String((interaction as any).status_name) }
        : {}),
    }),
    ctx: { tenantId: tenant, occurredAt, actor: maybeUserActor(user) },
    idempotencyKey: `interaction_logged:${interaction.interaction_id}:${occurredAt}`,
  });

  await publishInteractionSearchEvent('INTERACTION_CREATED', tenant, interaction.interaction_id, {
    clientId: interaction.client_id,
    contactId: interaction.contact_name_id,
    userId: interaction.user_id,
    changedFields,
  });

  if (revalidate) {
    revalidatePath('/msp/contacts/[id]', 'page');
    revalidatePath('/msp/clients/[id]', 'page');
  }
}

export async function createInteractionWithSideEffects(
  params: CreateInteractionWithSideEffectsParams,
): Promise<{ interaction: IInteraction; publishSideEffects: () => Promise<void> }> {
  const interaction = await createInteractionRecord(params);

  return {
    interaction,
    publishSideEffects: () => publishInteractionCreatedSideEffects({
      tenant: params.tenant,
      user: params.user,
      interaction,
      changedFields: params.changedFields,
    }),
  };
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function resolveInteractionWindow(
  interaction: Pick<IInteraction, 'start_time' | 'end_time' | 'duration'>,
): { start: Date; end: Date } | null {
  const start = toDate(interaction.start_time);
  if (!start) return null;

  const explicitEnd = toDate(interaction.end_time);
  if (explicitEnd && explicitEnd.getTime() > start.getTime()) {
    return { start, end: explicitEnd };
  }

  // Calendars need a non-empty window; fall back to the logged duration, then to 30 minutes.
  const minutes = typeof interaction.duration === 'number' && interaction.duration > 0
    ? interaction.duration
    : 30;
  return { start, end: new Date(start.getTime() + minutes * 60000) };
}

/**
 * Whose calendar an interaction lands on: the requested users once de-duplicated, or the
 * creator when nothing was requested. Callers must gate `user_schedule:update` before
 * booking anyone other than the creator.
 */
export function resolveScheduleAssignees(
  currentUserId: string,
  requested: string[] | null | undefined,
  callerUserType: string | null | undefined,
): string[] {
  const unique = Array.from(new Set(
    (requested ?? [])
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter((id) => id.length > 0),
  ));
  if (unique.length > 0) return unique;
  // Never default a calendar to a caller who is not a licensed user (e.g. a service principal).
  if (!isLicensedUserType(callerUserType)) {
    throw new HumanWorkOwnerRequiredError('assignees');
  }
  return [currentUserId];
}

export interface CreateInteractionScheduleEntryParams {
  tenant: string;
  trx: Knex.Transaction;
  interaction: IInteraction;
  assignedUserIds: string[];
  assignedByUserId: string;
}

/**
 * Puts an interaction on the assignees' AlgaPSA calendar. Mirrors the schedule entry the
 * Teams flow already creates, so every interaction type — call, email, in-person — can
 * show up on a schedule instead of only online meetings.
 *
 * Returns the after-commit publisher, or null when the interaction has no start time.
 */
export async function createInteractionScheduleEntry({
  tenant,
  trx,
  interaction,
  assignedUserIds,
  assignedByUserId,
}: CreateInteractionScheduleEntryParams): Promise<{
  entry: IScheduleEntry;
  publishScheduleEntryCreated: () => Promise<void>;
} | null> {
  const window = resolveInteractionWindow(interaction);
  if (!window || assignedUserIds.length === 0) {
    return null;
  }

  const entry = await ScheduleEntry.create(
    trx,
    tenant,
    {
      title: interaction.title,
      scheduled_start: window.start,
      scheduled_end: window.end,
      work_item_type: 'interaction',
      work_item_id: interaction.interaction_id,
      status: 'scheduled',
      assigned_user_ids: assignedUserIds,
      is_recurring: false,
      is_private: false,
    },
    {
      assignedUserIds,
      assignedByUserId,
    },
  );

  return {
    entry,
    publishScheduleEntryCreated: async () => {
      try {
        await publishWorkflowEvent({ eventType: 'SCHEDULE_ENTRY_CREATED', payload: buildScheduleEntryCreatedPayload({ userId: assignedByUserId, entryId: entry.entry_id, changes: {
              after: entry,
              assignedUserIds,
            } }), ctx: { tenantId: tenant, actor: { actorType: 'USER', actorUserId: assignedByUserId } } });
      } catch (eventError) {
        console.error('[interactionCreateHelper] Failed to publish SCHEDULE_ENTRY_CREATED event:', eventError);
      }
    },
  };
}

/**
 * Schedule entries hang off an interaction by (work_item_type, work_item_id) with no FK
 * cascade (Citus), so they must be removed explicitly — otherwise a deleted interaction
 * leaves a ghost block on the calendar.
 */
export async function deleteInteractionScheduleEntries(
  trx: Knex.Transaction,
  tenant: string,
  interactionId: string,
): Promise<string[]> {
  const entries = await ScheduleEntry.getByWorkItem(trx, tenant, interactionId, 'interaction');
  const deletedEntryIds: string[] = [];

  for (const entry of entries) {
    await ScheduleEntry.delete(trx, tenant, entry.entry_id);
    deletedEntryIds.push(entry.entry_id);
  }

  return deletedEntryIds;
}

/**
 * Keeps a linked schedule entry in step with the interaction it represents: renamed,
 * rescheduled, or — once the interaction has no start time left — removed.
 */
export async function syncInteractionScheduleEntries(
  trx: Knex.Transaction,
  tenant: string,
  interaction: IInteraction,
): Promise<void> {
  const entries = await ScheduleEntry.getByWorkItem(trx, tenant, interaction.interaction_id, 'interaction');
  if (entries.length === 0) return;

  const window = resolveInteractionWindow(interaction);
  if (!window) {
    await deleteInteractionScheduleEntries(trx, tenant, interaction.interaction_id);
    return;
  }

  for (const entry of entries) {
    await ScheduleEntry.update(trx, tenant, entry.entry_id, {
      ...(interaction.title ? { title: interaction.title } : {}),
      scheduled_start: window.start,
      scheduled_end: window.end,
    });
  }
}
