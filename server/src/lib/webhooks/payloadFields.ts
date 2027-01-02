import { z } from 'zod';

/**
 * Canonical list of selectable fields for ticket-event webhook payloads.
 * Users pick a subset; whatever they leave out gets stripped before delivery.
 *
 * `ticket_id` is intentionally not in this list. It is an always-required
 * correlation key that consumers can never turn off.
 *
 * `comment`, `changes` and `external_link` are group toggles: selecting them includes the
 * entire sub-object when present for the event.
 *
 * `comments` includes the full thread for the ticket, fetched fresh per event.
 */
export const WEBHOOK_TICKET_PAYLOAD_FIELDS = [
  'ticket_number',
  'title',
  'url',
  'status_id',
  'status_name',
  'is_closed',
  'response_state',
  'previous_status_id',
  'previous_status_name',
  'previous_response_state',
  'new_response_state',
  'priority_id',
  'priority_name',
  'previous_priority_id',
  'previous_priority_name',
  'new_priority_id',
  'new_priority_name',
  'client_id',
  'client_name',
  'contact_name_id',
  'contact_name',
  'contact_email',
  'assigned_to',
  'assigned_to_name',
  'previous_assigned_to',
  'previous_assigned_to_name',
  'assigned_team_id',
  'sla_policy_id',
  'sla_policy_name',
  'sla_stage',
  'sla_target_at',
  'sla_breached_at',
  'sla_overdue_seconds',
  'board_id',
  'board_name',
  'category_id',
  'subcategory_id',
  'entered_at',
  'updated_at',
  'closed_at',
  'due_date',
  'ticket_origin',
  'source',
  'tags',
  'comment',
  'changes',
  'comments',
  'external_link',
] as const;

export type WebhookTicketPayloadField = (typeof WEBHOOK_TICKET_PAYLOAD_FIELDS)[number];

/**
 * Combined project/project-task selectable fields. Both project-level and
 * task-level events use the `project` entity allowlist.
 *
 * `project_id` is always retained through ALWAYS_INCLUDED_KEYS_BY_ENTITY.
 * `task_id` is selectable and task subscribers also retain it via
 * applyPayloadAllowlist(..., extraAlwaysIncluded:['task_id']).
 */
export const WEBHOOK_PROJECT_PAYLOAD_FIELDS = [
  'project_name',
  'wbs_code',
  'description',
  'status_id',
  'status_name',
  'is_closed',
  'previous_status_id',
  'previous_status_name',
  'client_id',
  'client_name',
  'contact_name_id',
  'contact_name',
  'contact_email',
  'assigned_to',
  'assigned_to_name',
  'start_date',
  'end_date',
  'budgeted_hours',
  'url',
  'changes',
  'phases',
  'task_counts',
  'comment',
  'comment_id',
  'checklist',
  'checklist_items',
  'previous_assigned_to',
  'task_id',
  'phase_id',
  'phase_name',
  'task_name',
  'estimated_hours',
  'actual_hours',
  'due_date',
  'priority_id',
  'priority_name',
  'tags',
  'external_link',
] as const;

export type WebhookProjectPayloadField = (typeof WEBHOOK_PROJECT_PAYLOAD_FIELDS)[number];

/**
 * Client/contact/client_location lifecycle events carry ids plus (on `.updated`)
 * `changed_fields` only; there are no record bodies. The entity's own id
 * (`client_id`, `contact_id`, `location_id`) is an always-required correlation
 * key; `client_id` on contact/client_location events is the parent reference
 * and is selectable like the other optional keys.
 */
export const WEBHOOK_QUOTE_PAYLOAD_FIELDS = ['client_id', 'quote_number', 'version', 'contact_id', 'opportunity_id', 'previous_status', 'new_status', 'currency_code', 'total_amount', 'performed_by_type', 'performed_by_id', 'sent_at', 'viewed_at', 'approved_at', 'accepted_at', 'rejected_at', 'expired_at', 'converted_at', 'conversion_reverted_at', 'superseded_at', 'cancelled_at', 'accepted_by_name', 'accepted_on_behalf', 'selected_optional_item_ids', 'rejection_reason', 'conversion_targets', 'contract_id', 'invoice_id', 'sales_order_id', 'released_invoice_id', 'superseded_by_quote_id', 'next_version'] as const;

export const WEBHOOK_CLIENT_PAYLOAD_FIELDS = ['changed_fields'] as const;
export const WEBHOOK_CONTACT_PAYLOAD_FIELDS = ['client_id', 'changed_fields'] as const;
export const WEBHOOK_CLIENT_LOCATION_PAYLOAD_FIELDS = ['client_id', 'changed_fields'] as const;

/**
 * Commercial asset fields are selectable in `payload_fields.asset` /
 * `payload_fields.checkout`, but excluded by default even when `payload_fields`
 * is `null` or `payload_fields[entity]` is `null`/omitted. License keys
 * (`product_key`, `license_key`, etc.) are never in any allowlist and never emitted.
 */
export const WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS = [
  'purchase_cost',
  'purchase_cost_currency',
  'purchase_date',
  'order_number',
  'vendor_id',
] as const;

export type WebhookCommercialPayloadField = (typeof WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS)[number];

/**
 * Selectable fields for `asset.*` webhook payloads. `asset_id` is always
 * included through ALWAYS_INCLUDED_KEYS_BY_ENTITY.
 */
export const WEBHOOK_ASSET_PAYLOAD_FIELDS = [
  // Asset identity & lifecycle
  'name',
  'asset_tag',
  'serial_number',
  'asset_type',
  'status',
  'previous_status',
  'location_id',
  'changed_fields',
  'created_at',
  'updated_at',
  'deleted_at',
  // Client
  'client_id',
  // Checkout & holder
  'checkout_id',
  'item_kind',
  'item_id',
  'quantity',
  'holder_kind',
  'holder_id',
  'holder_name',
  'expected_checkin_at',
  'checked_out_at',
  'checked_in_at',
  'source',
  'acceptance_state',
  'note',
  'transfer',
  'previous_checkout_id',
  // Opt-in-only commercial fields
  ...WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS,
] as const;

export type WebhookAssetPayloadField = (typeof WEBHOOK_ASSET_PAYLOAD_FIELDS)[number];

/**
 * Selectable fields for `checkout.*` webhook payloads. `checkout_id` is always
 * included through ALWAYS_INCLUDED_KEYS_BY_ENTITY.
 */
export const WEBHOOK_CHECKOUT_PAYLOAD_FIELDS = [
  // Asset identity & lifecycle
  'asset_id',
  'name',
  'asset_tag',
  'serial_number',
  'asset_type',
  'status',
  'previous_status',
  'location_id',
  'changed_fields',
  'created_at',
  'updated_at',
  'deleted_at',
  // Client
  'client_id',
  // Checkout & holder
  'item_kind',
  'item_id',
  'quantity',
  'holder_kind',
  'holder_id',
  'holder_name',
  'expected_checkin_at',
  'checked_out_at',
  'checked_in_at',
  'source',
  'acceptance_state',
  'note',
  'requested_by_user_id',
  'requested_at',
  'approved_by_user_id',
  'approved_at',
  'rejected_by_user_id',
  'rejected_at',
  'rejection_note',
  'checkin_requested_by_user_id',
  'checkin_requested_at',
  'method',
  'signer_name',
  'accepted_at',
  'declined_at',
  'transfer',
  'previous_checkout_id',
  // Opt-in-only commercial fields
  ...WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS,
] as const;

export type WebhookCheckoutPayloadField = (typeof WEBHOOK_CHECKOUT_PAYLOAD_FIELDS)[number];

/**
 * Per-entity selectable payload field registry. New entities are added here so
 * validation, OpenAPI docs, UI controls, and runtime projection stay aligned.
 */
export const WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY = {
  ticket: WEBHOOK_TICKET_PAYLOAD_FIELDS,
  project: WEBHOOK_PROJECT_PAYLOAD_FIELDS,
  client: WEBHOOK_CLIENT_PAYLOAD_FIELDS,
  contact: WEBHOOK_CONTACT_PAYLOAD_FIELDS,
  client_location: WEBHOOK_CLIENT_LOCATION_PAYLOAD_FIELDS,
  quote: WEBHOOK_QUOTE_PAYLOAD_FIELDS,
  asset: WEBHOOK_ASSET_PAYLOAD_FIELDS,
  checkout: WEBHOOK_CHECKOUT_PAYLOAD_FIELDS,
} as const satisfies Record<string, readonly string[]>;

export type WebhookPayloadEntity = keyof typeof WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY;
export type SupportedPayloadField =
  (typeof WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY)[WebhookPayloadEntity][number];

/**
 * The payload entities a delivered event can carry. Shared by the OpenAPI spec
 * and the `event_filter.entity_types` validator so the advertised enum and the
 * accepted values cannot drift.
 */
export const WEBHOOK_PAYLOAD_ENTITIES = Object.keys(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY) as [
  WebhookPayloadEntity,
  ...WebhookPayloadEntity[],
];

/**
 * Per-entity always-required correlation keys. These never get stripped
 * regardless of the user's allowlist.
 */
export const ALWAYS_INCLUDED_KEYS_BY_ENTITY = {
  ticket: ['ticket_id'],
  project: ['project_id'],
  client: ['client_id'],
  contact: ['contact_id'],
  client_location: ['location_id'],
  quote: ['quote_id'],
  asset: ['asset_id'],
  checkout: ['checkout_id'],
} as const satisfies Record<WebhookPayloadEntity, readonly string[]>;

/**
 * Per-entity selectable fields that are EXCLUDED by default when
 * `payload_fields` is `null` or `payload_fields[entity]` is `null`/omitted.
 * Subscribers only receive these fields when they explicitly name them in
 * `payload_fields[entity]`.
 */
export const OPT_IN_ONLY_PAYLOAD_FIELDS_BY_ENTITY: Partial<
  Record<WebhookPayloadEntity, readonly string[]>
> = {
  asset: WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS,
  checkout: WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS,
};

export function optInOnlyPayloadFieldsForEntity(entity: string): readonly string[] {
  return OPT_IN_ONLY_PAYLOAD_FIELDS_BY_ENTITY[entity as WebhookPayloadEntity] ?? [];
}

/**
 * Default selectable fields for an entity (every selectable field except
 * opt-in-only fields). Used by the admin UI so opt-in-only fields start
 * unchecked and saving the default selection stores `null`.
 */
export function defaultSelectablePayloadFieldsForEntity(entity: string): string[] {
  const all = (WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY as Record<string, readonly string[]>)[entity] ?? [];
  const optInOnly = new Set<string>(optInOnlyPayloadFieldsForEntity(entity));
  return optInOnly.size === 0 ? [...all] : all.filter((field) => !optInOnly.has(field));
}

/**
 * Per-webhook payload field configuration:
 *   null              - full payload for every entity (default).
 *   {}                - same as null (no per-entity overrides).
 *   { ticket: null }  - full payload for that entity (explicit).
 *   { ticket: [] }    - required-only (ticket_id + envelope) for that entity.
 *   { ticket: [a,b] } - only those fields (plus required) for that entity.
 *
 * Entities not present in the map fall back to "full payload".
 */
export const payloadFieldsByEntitySchema = z
  .record(z.string(), z.array(z.string()).nullable())
  .nullable()
  .superRefine((value, ctx) => {
    if (!value) return;
    for (const [entity, fields] of Object.entries(value)) {
      const allowed =
        (WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY as Record<string, readonly string[]>)[entity];
      if (!allowed) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [entity],
          message: `Unknown webhook entity "${entity}"`,
          params: {
            messageKey: 'msp/profile:errors.webhooks.validation.unknownEntity',
            messageParams: { entity },
          },
        });
        continue;
      }
      if (fields === null) continue;
      const allowedSet = new Set(allowed);
      for (const field of fields) {
        if (!allowedSet.has(field)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [entity],
            message: `Unknown field "${field}" for entity "${entity}"`,
            params: {
              messageKey: 'msp/profile:errors.webhooks.validation.unknownField',
              messageParams: { field, entity },
            },
          });
        }
      }
    }
  });

/**
 * Derive the entity portion of a public event type ("ticket.created" -> "ticket").
 */
export function webhookEntityForEventType(publicEventType: string): string {
  const dot = publicEventType.indexOf('.');
  return dot > 0 ? publicEventType.slice(0, dot) : publicEventType;
}

/**
 * Project a fully-built webhook payload down to a per-subscriber field
 * allowlist for the given entity. When `allowedFields` is null (the default),
 * returns the payload minus any `OPT_IN_ONLY_PAYLOAD_FIELDS_BY_ENTITY` keys
 * (returning the original object reference unchanged when nothing is excluded).
 */
export function applyPayloadAllowlist<T extends Record<string, unknown>>(
  entity: string,
  payload: T,
  allowedFields: string[] | null,
  extraAlwaysIncluded: string[] = [],
): T {
  if (allowedFields === null) {
    const optInOnly = optInOnlyPayloadFieldsForEntity(entity);
    if (optInOnly.length === 0) {
      return payload;
    }
    const excluded = new Set<string>(optInOnly);
    if (!Object.keys(payload).some((key) => excluded.has(key))) {
      return payload;
    }
    const projected: Record<string, unknown> = {};
    for (const key of Object.keys(payload)) {
      if (!excluded.has(key)) {
        projected[key] = payload[key];
      }
    }
    return projected as T;
  }

  const allowed = new Set<string>(allowedFields);
  for (const key of ALWAYS_INCLUDED_KEYS_BY_ENTITY[entity as WebhookPayloadEntity] ?? []) {
    allowed.add(key);
  }
  for (const key of extraAlwaysIncluded) {
    allowed.add(key);
  }
  // Kept here rather than with the always-included keys, which also become filterable fields.
  if (entity === 'ticket' || entity === 'project') {
    allowed.add('origin');
  }

  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(payload)) {
    if (allowed.has(key)) {
      projected[key] = payload[key];
    }
  }

  return projected as T;
}
