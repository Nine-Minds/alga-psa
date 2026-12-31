/**
 * Ticket API Schemas
 * Validation schemas for ticket-related API endpoints
 */

import { z } from 'zod';
import { ASSET_OWNERSHIPS, type TicketMaterialBillingMode } from '@alga-psa/types';
import { formatBlockNoteContent } from '@alga-psa/formatting/blocknoteUtils';
import { 
  uuidSchema, 
  createListQuerySchema, 
  createUpdateSchema,
  baseFilterSchema,
  booleanTransform,
  arrayTransform
} from './common';

const MAX_TICKET_COMMENT_LENGTH = 5000;
const ticketNotificationSuppressionSchema = {
  suppressContactNotifications: z.boolean().optional(),
  suppressInternalNotifications: z.boolean().optional(),
};

function validateTicketNotificationSuppression(
  // `unknown` props keep this callback contravariance-compatible with every
  // schema it refines — createUpdateSchema() output types its fields as
  // unknown, which a `boolean`-typed parameter rejects.
  value: {
    suppressContactNotifications?: unknown;
    suppressInternalNotifications?: unknown;
  },
  ctx: z.RefinementCtx,
): void {
  if (value.suppressInternalNotifications === true && value.suppressContactNotifications !== true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['suppressInternalNotifications'],
      message: 'suppressInternalNotifications requires suppressContactNotifications',
    });
  }
}

/** ISO 8601 datetime with an explicit offset (`Z` or `+hh:mm`); date-only values are rejected. */
const offsetDatetimeSchema = z.string().datetime({ offset: true });

export const historicalTimestampSchema = offsetDatetimeSchema.refine(
  (value) => Date.parse(value) <= Date.now(),
  'Timestamp must not be in the future',
);

/** Historical timestamps may not be in the future; compared against the clock at parse time. */
function addIfFuture(value: unknown, path: string, ctx: z.RefinementCtx): void {
  if (typeof value !== 'string') return;
  const time = Date.parse(value);
  if (!Number.isNaN(time) && time > Date.now()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [path],
      message: `${path} must not be in the future`,
    });
  }
}

function getVisibleCommentLength(value: string): number {
  return formatBlockNoteContent(value).text.trim().length;
}

// Ticket attributes schema (flexible JSON object)
const ticketAttributesSchema = z.record(z.string(), z.unknown()).optional();

// External system links. `url` is constrained to http(s) so javascript:/data:
// links can never be persisted; the action layer revalidates.
const httpUrlSchema = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), 'URL must use http or https');

export const externalLinkRelationshipSchema = z.enum(['origin', 'mirror', 'reference']);

export const externalLinkActorSchema = z.object({
  id: z.string().nullable().optional(),
  handle: z.string().nullable().optional(),
  display_name: z.string().nullable().optional(),
  url: httpUrlSchema.nullable().optional(),
});

export const createExternalLinkSchema = z.object({
  portal_visible: z.boolean().optional(),
  entity_type: z.enum(['ticket', 'comment']).optional(),
  comment_id: uuidSchema.optional(),
  system: z.string().trim().min(1, 'System is required'),
  external_id: z.string().trim().min(1, 'External ID is required'),
  external_parent_id: z.string().nullable().optional(),
  realm: z.string().nullable().optional(),
  url: httpUrlSchema.nullable().optional(),
  title: z.string().trim().max(500).nullable().optional(),
  relationship: externalLinkRelationshipSchema.optional(),
  actor: externalLinkActorSchema.nullable().optional(),
  external_status: z.string().nullable().optional(),
  external_updated_at: z.string().datetime().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();

/**
 * Ticket-level link shape for inline `external_links` arrays on ticket create.
 * The POST /tickets/{id}/external-links endpoint uses the full
 * `createExternalLinkSchema` so integrations can also attach comment-level
 * references by supplying `entity_type`/`comment_id`.
 */
export const createTicketExternalLinkSchema = createExternalLinkSchema.omit({
  entity_type: true,
  comment_id: true,
  portal_visible: true,
});

export const updateExternalLinkSchema = z.object({
  portal_visible: z.boolean().optional(),
  relationship: externalLinkRelationshipSchema.optional(),
  url: httpUrlSchema.nullable().optional(),
  title: z.string().trim().max(500).nullable().optional(),
  actor: externalLinkActorSchema.nullable().optional(),
  external_status: z.string().nullable().optional(),
  external_updated_at: z.string().datetime().nullable().optional(),
  last_synced_at: z.string().datetime().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();

export const externalLinkLookupQuerySchema = z.object({
  system: z.string().trim().min(1, 'system is required'),
  external_id: z.string().trim().min(1, 'external_id is required'),
  external_parent_id: z.string().optional(),
  // Empty selects links without a site; omitted means any site.
  realm: z.string().trim().optional(),
});

/** Ticket-level links accepted inline on ticket create. */
export const inlineTicketExternalLinksSchema = z.array(createTicketExternalLinkSchema).optional();

export type CreateExternalLinkData = z.infer<typeof createExternalLinkSchema>;
export type UpdateExternalLinkData = z.infer<typeof updateExternalLinkSchema>;

// Create ticket schema. The object stays addressable as `createTicketFieldsSchema`
// because the cross-field suppression refinement below turns `createTicketSchema`
// into an effect, and `.omit()`/`.partial()` only exist on the plain object.
export const createTicketFieldsSchema = z.object({
  title: z.string().min(1, 'Title is required').max(255),
  url: z.string().url().optional(),
  board_id: uuidSchema,
  client_id: uuidSchema,
  /** Omitted asks the contact where the ticket belongs; null is "explicitly none" and is kept. */
  location_id: uuidSchema.nullish(),
  contact_name_id: uuidSchema.optional(),
  /** A contact group of the ticket's client. Omitted takes the client's default group; null is "explicitly none" and is kept. */
  contact_group_id: uuidSchema.nullish(),
  status_id: uuidSchema,
  category_id: uuidSchema.optional(),
  subcategory_id: uuidSchema.optional(),
  assigned_to: uuidSchema.nullable().optional(),
  assigned_team_id: uuidSchema.nullable().optional(),
  priority_id: uuidSchema,
  // Optional classification references; stored as nullable same-tenant UUIDs.
  severity_id: uuidSchema.optional(),
  urgency_id: uuidSchema.optional(),
  impact_id: uuidSchema.optional(),
  attributes: ticketAttributesSchema,
  tags: z.array(z.string()).optional(),
  external_links: inlineTicketExternalLinksSchema,
  // On creation, supplying `entered_at` marks the ticket as a
  // historical record: created silently, no SLA, no notifications, webhooks or
  // workflows. `closed_at` / `closed_by` describe a ticket imported already closed.
  entered_at: historicalTimestampSchema.optional(),
  closed_at: offsetDatetimeSchema.optional(),
  closed_by: uuidSchema.optional(),
  // Devices the ticket is raised against. Linked in the ticket's own
  // transaction, so a rejected asset leaves no orphan ticket. The first asset
  // also lends its billing profile (the from-asset rule, which the web create
  // applies the same way).
  asset_ids: z.array(uuidSchema).max(50).optional(),
  // The project task this ticket is work on. Linked in the ticket's own
  // transaction, so an unknown or unauthorized task leaves no orphan ticket —
  // the same rule the asset links above follow. A new ticket has no time
  // entries yet, so the link re-attributes nothing; it decides where the time
  // logged from here on bills (alga-2026-0002622).
  project_task: z.object({
    task_id: uuidSchema,
    bill_under_project: z.boolean().optional().default(true),
  }).optional(),
  // Create silently: no customer-facing ticket-created email (which otherwise
  // falls back to the client email when the ticket has no contact) and no
  // portal/in-app notifications. Audit, workflows and webhooks are unaffected.
  ...ticketNotificationSuppressionSchema,
});

export const createTicketSchema = createTicketFieldsSchema
  .superRefine(validateTicketNotificationSuppression);

function validateHistoricalTicketFields(
  value: { entered_at?: string; closed_at?: string; closed_by?: string },
  ctx: z.RefinementCtx,
): void {
  addIfFuture(value.closed_at, 'closed_at', ctx);
  if (!value.entered_at) {
    for (const field of ['closed_at', 'closed_by'] as const) {
      if (value[field] !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `${field} requires entered_at` });
    }
  }
  if (value.closed_by !== undefined && value.closed_at === undefined && value.entered_at) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['closed_by'], message: 'closed_by requires closed_at' });
  }
  if (value.entered_at && value.closed_at) {
    const entered = Date.parse(value.entered_at);
    const closed = Date.parse(value.closed_at);
    if (!Number.isNaN(entered) && !Number.isNaN(closed) && closed < entered) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['closed_at'], message: 'closed_at must not be before entered_at' });
    }
  }
}

export const createTicketRequestSchema = createTicketSchema.superRefine(validateHistoricalTicketFields);

// Update ticket schema (all fields optional; contact_name_id is nullable so it can be cleared).
// `external_links` is create-only: it is written through the dedicated
// external-links endpoints, never as part of an ordinary ticket update, so it is
// omitted here and defensively stripped by the service. Classification
// references are create-only in this API surface and are omitted for the same
// reason, preserving the existing accepted update request set.
export const updateTicketSchema = createUpdateSchema(
  createTicketFieldsSchema.omit({
    external_links: true,
    severity_id: true,
    urgency_id: true,
    impact_id: true,
    // Closure fields remain specific to historical create and status updates.
    closed_at: true,
    closed_by: true,
    // Create-only: later links go through POST /tickets/{id}/assets.
    asset_ids: true,
    // Create-only: later links go through POST /tickets/{id}/project-links.
    project_task: true,
  })
).extend({
  contact_name_id: uuidSchema.nullable().optional(),
  // Nullable so a re-classification can clear them: picking a category with no
  // children has to drop the old parent's subcategory in the same request.
  category_id: uuidSchema.nullable().optional(),
  subcategory_id: uuidSchema.nullable().optional(),
  ...ticketNotificationSuppressionSchema,
  // Close despite unmet close rules; honored only when the caller's user holds
  // ticket:close_override. Stripped before the row update.
  override_close_rules: z.boolean().optional(),
  override_close_rules_reason: z.string().nullable().optional(),
  // Sync-mode bundle master boundary changes require an explicit choice.
  propagateToChildren: z.boolean().optional(),
}).superRefine(validateTicketNotificationSuppression);

// Ticket status update schema
export const updateTicketStatusSchema = z.object({
  status_id: uuidSchema,
  // Honored when the update closes the ticket; must not be in the future.
  closed_at: z.string().datetime().optional(),
  closed_by: uuidSchema.optional(),
  ...ticketNotificationSuppressionSchema,
  override_close_rules: z.boolean().optional(),
  override_close_rules_reason: z.string().nullable().optional(),
  // Sync-mode bundle master boundary changes require an explicit choice.
  propagateToChildren: z.boolean().optional()
}).superRefine(validateTicketNotificationSuppression)
  .superRefine((value, ctx) => addIfFuture(value.closed_at, 'closed_at', ctx));

// Ticket assignment schema
export const updateTicketAssignmentSchema = z.object({
  assigned_to: uuidSchema.nullable().optional(),
  ...ticketNotificationSuppressionSchema,
}).superRefine(validateTicketNotificationSuppression);

// Mobile ticket checklist writes intentionally expose only the subset needed
// for field execution. Template administration, assignment editing, ordering,
// and deletion remain on the web surface.
export const createTicketChecklistItemSchema = z.object({
  item_name: z.string().trim().min(1, 'Checklist item name is required'),
  description: z.string().nullable().optional(),
  is_required: z.boolean().optional(),
}).strict();

export const updateTicketChecklistCompletionSchema = z.object({
  completed: z.boolean(),
}).strict();

export type CreateTicketChecklistItemData = z.infer<typeof createTicketChecklistItemSchema>;
export type UpdateTicketChecklistCompletionData = z.infer<typeof updateTicketChecklistCompletionSchema>;

// Mirrors TicketMaterialBillingMode (packages/types material.interfaces); the satisfies clause keeps them in lockstep.
export const TICKET_MATERIAL_BILLING_MODES = ['billable', 'non_billable', 'contract_covered'] as const satisfies readonly TicketMaterialBillingMode[];

export const createTicketMaterialSchema = z.object({
  service_id: uuidSchema,
  quantity: z.number().positive('Quantity must be greater than 0'),
  rate: z.number().min(0, 'Rate must be 0 or greater'),
  currency_code: z.string().trim().min(3).max(3).transform((value) => value.toUpperCase()),
  description: z.string().trim().max(1000).nullable().optional(),
  // Serialized tracked products require the specific stock unit to deliver.
  unit_id: uuidSchema.nullable().optional().describe('Stock unit to deliver; required for serial-numbered products.'),
  // How the row relates to invoicing; the materials core defaults to 'billable' and owns the
  // rate/contract combination rules (MaterialValidationError -> 400 with the field path).
  billing_mode: z.enum(TICKET_MATERIAL_BILLING_MODES).optional()
    .describe("Defaults to 'billable'. non_billable and contract_covered rows keep stock/COGS/history but are never invoiced and require rate 0."),
  contract_id: uuidSchema.nullable().optional()
    .describe("Covering contract; only for billing_mode 'contract_covered'. Must be an active contract assigned to the ticket's client."),
  // Serialized, asset-creating products only: ownership of the asset created on delivery.
  asset_ownership: z.enum(ASSET_OWNERSHIPS).nullable().optional()
    .describe("Ownership ('client' or 'msp') of the asset created on delivery; omit to use the product default."),
});

export const ticketMaterialResponseSchema = z.object({
  ticket_material_id: uuidSchema,
  ticket_id: uuidSchema,
  client_id: uuidSchema,
  service_id: uuidSchema,
  service_name: z.string().nullable().optional(),
  sku: z.string().nullable().optional(),
  is_serialized: z.boolean().optional(),
  quantity: z.number(),
  rate: z.number().describe('Integer minor units (cents).'),
  currency_code: z.string(),
  description: z.string().nullable().optional(),
  is_billed: z.boolean(),
  billed_invoice_id: uuidSchema.nullable().optional(),
  billed_at: z.string().nullable().optional(),
  billing_mode: z.enum(TICKET_MATERIAL_BILLING_MODES).describe('billable rows invoice; non_billable and contract_covered never do.'),
  contract_id: uuidSchema.nullable().optional(),
  contract_name: z.string().nullable().optional(),
  asset_ownership: z.enum(ASSET_OWNERSHIPS).nullable().optional()
    .describe("Ownership of the asset created by this material's delivery; null when no asset was created. The asset is created after the transaction commits, so the POST response can return null here; a later GET returns the resolved value."),
  quantity_locked: z.boolean().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  warnings: z.array(z.string()).optional()
    .describe('Present on POST only, when a delivered serialized unit could not be linked to an asset (cross-client or ambiguous serial, already linked, checkout refused or failed). The material was still added.'),
});

// Ticket filter schema
export const ticketFilterSchema = baseFilterSchema.extend({
  title: z.string().optional(),
  ticket_number: z.string().optional(),
  board_id: uuidSchema.optional(),
  client_id: uuidSchema.optional(),
  location_id: uuidSchema.optional(),
  contact_name_id: uuidSchema.optional(),
  contact_group_id: uuidSchema.optional(),
  status_id: uuidSchema.optional(),
  status_ids: arrayTransform(uuidSchema).optional(),
  category_id: uuidSchema.optional(),
  subcategory_id: uuidSchema.optional(),
  entered_by: uuidSchema.optional(),
  assigned_to: uuidSchema.optional(),
  priority_id: uuidSchema.optional(),
  is_open: booleanTransform.optional(),
  is_closed: booleanTransform.optional(),
  has_assignment: booleanTransform.optional(),
  // Whose turn it is: awaiting_client (we replied) or awaiting_internal (client replied).
  response_state: z.enum(['awaiting_client', 'awaiting_internal']).optional(),
  entered_from: z.string().datetime().optional(),
  entered_to: z.string().datetime().optional(),
  closed_from: z.string().datetime().optional(),
  closed_to: z.string().datetime().optional(),
  client_name: z.string().optional(),
  contact_name: z.string().optional(),
  status_name: z.string().optional(),
  priority_name: z.string().optional(),
  category_name: z.string().optional(),
  board_name: z.string().optional(),
  external_system: z.string().optional(),
  external_id: z.string().optional(),
  external_realm: z.string().optional(),
  // 'bundled' collapses bundle children under their master (the web list's
  // default); 'individual' lists every ticket. Omitted = individual, which
  // keeps existing API consumers' result sets unchanged.
  bundle_view: z.enum(['bundled', 'individual']).optional(),
  tags: z.union([
    z.array(z.string()),
    arrayTransform(z.string())
  ]).transform(tags => tags.map(tag => tag.trim().toLowerCase()).filter(tag => tag.length > 0)).optional()
});

// Ticket list query schema
export const ticketListQuerySchema = createListQuerySchema(ticketFilterSchema);

// Ticket response schema
export const ticketResponseSchema = z.object({
  ticket_id: uuidSchema,
  ticket_number: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  severity_id: uuidSchema.nullable().optional(),
  urgency_id: uuidSchema.nullable().optional(),
  impact_id: uuidSchema.nullable().optional(),
  board_id: uuidSchema,
  client_id: uuidSchema,
  location_id: uuidSchema.nullable(),
  contact_name_id: uuidSchema.nullable(),
  /** MSP callers only, like contact_group_name; absent for client portal callers. */
  contact_group_id: uuidSchema.nullable().optional(),
  status_id: uuidSchema,
  category_id: uuidSchema.nullable(),
  subcategory_id: uuidSchema.nullable(),
  entered_by: uuidSchema,
  updated_by: uuidSchema.nullable(),
  closed_by: uuidSchema.nullable(),
  assigned_to: uuidSchema.nullable(),
  entered_at: z.string().datetime(),
  updated_at: z.string().datetime().nullable(),
  closed_at: z.string().datetime().nullable(),
  attributes: ticketAttributesSchema,
  priority_id: uuidSchema,
  tenant: uuidSchema,
  tags: z.array(z.string()).optional()
});

// Ticket with related data response schema
export const ticketWithDetailsResponseSchema = ticketResponseSchema.extend({
  // Joined fields
  client_name: z.string().optional(),
  contact_name: z.string().optional(),
  contact_group_name: z.string().nullable().optional(),
  status_name: z.string().optional(),
  priority_name: z.string().optional(),
  category_name: z.string().optional(),
  subcategory_name: z.string().optional(),
  board_name: z.string().optional(),
  entered_by_name: z.string().optional(),
  assigned_to_name: z.string().optional(),
  location_name: z.string().optional(),
  location_address: z.string().nullable().optional(),
  // Newest of the ticket's own timestamps and its newest visible comment.
  // List-only (computed in SQL); client-portal callers see public activity only.
  latest_activity_at: z.string().datetime().nullable().optional(),

  // Related objects
  client: z.object({
    client_id: uuidSchema,
    client_name: z.string(),
    email: z.string().nullable(),
    phone_no: z.string().nullable()
  }).optional(),
  
  contact: z.object({
    contact_name_id: uuidSchema,
    full_name: z.string(),
    email: z.string(),
    phone_number: z.string().nullable()
  }).optional(),
  
  status: z.object({
    status_id: uuidSchema,
    status_name: z.string(),
    is_closed: z.boolean(),
    order_number: z.number()
  }).optional(),
  
  priority: z.object({
    priority_id: uuidSchema,
    priority_name: z.string(),
    order_number: z.number()
  }).optional(),
  
  category: z.object({
    category_id: uuidSchema,
    category_name: z.string()
  }).optional(),
  
  assigned_user: z.object({
    user_id: uuidSchema,
    first_name: z.string(),
    last_name: z.string(),
    email: z.string()
  }).optional(),
  description_html: z.string().optional()
});

export function isValidIanaTimeZone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

// Scheduled publication mirrors the web composer rules: only client-visible
// comments can be withheld, the instant must be in the future, and the IANA
// zone the author scheduled in is stored alongside it.
function validateScheduledCommentPublication(
  data: { scheduled_publish_at?: string; scheduled_publish_tz?: string; is_internal?: boolean },
  ctx: z.RefinementCtx
): void {
  if (!data.scheduled_publish_at) {
    if (data.scheduled_publish_tz) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scheduled_publish_at'], message: 'scheduled_publish_at is required when scheduled_publish_tz is set' });
    }
    return;
  }
  if (new Date(data.scheduled_publish_at).getTime() <= Date.now()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scheduled_publish_at'], message: 'Scheduled publication time must be in the future' });
  }
  if (data.is_internal) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scheduled_publish_at'], message: 'Only client-visible comments can be scheduled' });
  }
  if (!data.scheduled_publish_tz || !isValidIanaTimeZone(data.scheduled_publish_tz)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scheduled_publish_tz'], message: 'A valid IANA time zone is required for scheduled comments' });
  }
}

/** Abuse ceiling shared with the normalizer: cc + bcc per comment. */
export const MAX_TICKET_COMMENT_EMAIL_RECIPIENTS = 20;

// One-off Cc/Bcc are a public-reply feature. Internal notes never email
// anyone outside the MSP, so the API rejects the fields rather than
// silently dropping them.
function validateTicketCommentEmailRecipients(
  data: { cc?: string[]; bcc?: string[]; is_internal?: boolean },
  ctx: z.RefinementCtx
): void {
  const total = (data.cc?.length ?? 0) + (data.bcc?.length ?? 0);
  if (total === 0) {
    return;
  }
  if (data.is_internal) {
    for (const field of ['cc', 'bcc'] as const) {
      if ((data[field]?.length ?? 0) > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: 'Cc/Bcc recipients cannot be added to an internal note',
        });
      }
    }
  }
  // Counted the way the normalizer counts: distinct addresses, case-insensitive,
  // with the error on the list that carried the address over the ceiling.
  const seen = new Set<string>();
  for (const field of ['cc', 'bcc'] as const) {
    for (const entry of data[field] ?? []) {
      const key = entry.trim().toLowerCase();
      if (!key || seen.has(key)) {
        continue;
      }
      if (seen.size >= MAX_TICKET_COMMENT_EMAIL_RECIPIENTS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `At most ${MAX_TICKET_COMMENT_EMAIL_RECIPIENTS} Cc and Bcc recipients are allowed on one comment`,
        });
        return;
      }
      seen.add(key);
    }
  }
}

function validateHistoricalComment(
  value: {
    created_at?: string;
    scheduled_publish_at?: string;
    scheduled_publish_tz?: string;
    cc?: unknown[];
    bcc?: unknown[];
  },
  ctx: z.RefinementCtx,
): void {
  if (value.created_at === undefined) return;
  const conflicts: Array<[string, unknown]> = [
    ['scheduled_publish_at', value.scheduled_publish_at],
    ['scheduled_publish_tz', value.scheduled_publish_tz],
    ['cc', value.cc],
    ['bcc', value.bcc],
  ];
  for (const [field, fieldValue] of conflicts) {
    if (fieldValue !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `${field} cannot be combined with created_at (historical comments are never delivered)`,
      });
    }
  }
}

// Ticket comment schemas
export const createTicketCommentSchema = z.object({
  comment_text: z.string()
    .min(1, 'Comment text is required')
    .refine((value) => getVisibleCommentLength(value) > 0, 'Comment text is required')
    .refine(
      (value) => getVisibleCommentLength(value) <= MAX_TICKET_COMMENT_LENGTH,
      `Comment text is too long (max ${MAX_TICKET_COMMENT_LENGTH} characters)`
    ),
  // No default: an unspecified visibility is distinguishable from an explicit false
  // (a service principal's unspecified comment is internal; an explicit public one needs act-as).
  is_internal: z.boolean().optional(),
  /**
   * Audience of a new thread on a co-managed ticket. Must agree with is_internal. `shared_it` (the MSP and the
   * client's IT) is open only on a ticket whose client has a live seat arrangement; a seat technician writes
   * `requester` or `shared_it`, never `organization_private`.
   */
  collaboration_audience: z.enum(['requester', 'shared_it', 'organization_private']).optional(),
  is_resolution: z.boolean().optional().default(false),
  time_spent: z.number().min(0).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  parent_comment_id: uuidSchema.optional(),
  external_links: inlineTicketExternalLinksSchema,
  scheduled_publish_at: z.string().datetime({ offset: true }).optional(),
  scheduled_publish_tz: z.string().min(1).max(64).optional(),
  cc: z.array(z.string().email()).max(MAX_TICKET_COMMENT_EMAIL_RECIPIENTS).optional(),
  bcc: z.array(z.string().email()).max(MAX_TICKET_COMMENT_EMAIL_RECIPIENTS).optional(),
  // Historical import: stores the comment with this timestamp and publishes nothing
  // (no notifications, webhooks, workflows or SLA first response).
  created_at: historicalTimestampSchema.optional(),
  ...ticketNotificationSuppressionSchema,
})
  .superRefine(validateTicketNotificationSuppression)
  .superRefine(validateScheduledCommentPublication)
  .superRefine(validateTicketCommentEmailRecipients)
  .superRefine(validateHistoricalComment);

export const updateTicketCommentSchema = z.object({
  comment_text: z.string()
    .min(1, 'Comment text is required')
    .refine((value) => getVisibleCommentLength(value) > 0, 'Comment text is required')
    .refine(
      (value) => getVisibleCommentLength(value) <= MAX_TICKET_COMMENT_LENGTH,
      `Comment text is too long (max ${MAX_TICKET_COMMENT_LENGTH} characters)`
    ),
});

export type UpdateTicketCommentData = z.infer<typeof updateTicketCommentSchema>;
export type CreateTicketMaterialData = z.infer<typeof createTicketMaterialSchema>;

/**
 * One-off recipient as stored on the comment and returned on comment reads.
 * Client-portal callers get the `bcc` list emptied before serialization.
 */
export const ticketCommentEmailRecipientSchema = z.object({
  email: z.string().email(),
  name: z.string().optional(),
  contact_id: uuidSchema.optional(),
  user_id: uuidSchema.optional(),
});

export const ticketCommentEmailRecipientsSchema = z.object({
  cc: z.array(ticketCommentEmailRecipientSchema),
  bcc: z.array(ticketCommentEmailRecipientSchema),
});

export const ticketCommentResponseSchema = z.object({
  comment_id: uuidSchema,
  ticket_id: uuidSchema,
  comment_text: z.string(),
  comment_html: z.string().optional(),
  is_internal: z.boolean(),
  time_spent: z.number().nullable(),
  created_by: uuidSchema.nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime().nullable(),
  tenant: uuidSchema,
  contact_id: uuidSchema.nullable().optional(),

  // Threading fields (mobile threaded comments)
  thread_id: uuidSchema.nullable().optional(),
  parent_comment_id: uuidSchema.nullable().optional(),
  deleted_at: z.string().datetime().nullable().optional(),

  // Joined fields
  created_by_name: z.string().nullable().optional(),
  actor_display_name: z.string().nullable().optional(),
  actor_organization_name: z.string().nullable().optional(),
  author_contact_id: uuidSchema.nullable().optional(),
  author_contact_name: z.string().nullable().optional(),
  author_contact_email: z.string().nullable().optional(),

  // One-off Cc/Bcc carried by this comment's email, null when none were set.
  email_recipients: ticketCommentEmailRecipientsSchema.nullable().optional()
});

// Ticket bulk operations schemas
export const bulkUpdateTicketSchema = z.object({
  tickets: z.array(z.object({
    ticket_id: uuidSchema,
    data: updateTicketSchema
  })).min(1).max(100)
});

export const bulkAssignTicketSchema = z.object({
  ticket_ids: z.array(uuidSchema).min(1).max(100),
  assigned_to: uuidSchema.optional()
});

export const bulkStatusUpdateSchema = z.object({
  ticket_ids: z.array(uuidSchema).min(1).max(100),
  status_id: uuidSchema
});

// Ticket statistics schema
export const ticketStatsResponseSchema = z.object({
  total_tickets: z.number(),
  open_tickets: z.number(),
  closed_tickets: z.number(),
  overdue_tickets: z.number(),
  unassigned_tickets: z.number(),
  tickets_by_status: z.record(z.string(), z.number()),
  tickets_by_priority: z.record(z.string(), z.number()),
  tickets_by_category: z.record(z.string(), z.number()),
  tickets_by_board: z.record(z.string(), z.number()),
  average_resolution_time: z.number().nullable(),
  tickets_created_today: z.number(),
  tickets_created_this_week: z.number(),
  tickets_created_this_month: z.number()
});

// Ticket search schema
export const ticketSearchSchema = z.object({
  query: z.string().min(1, 'Search query is required'),
  fields: z.union([
    z.array(z.enum(['title', 'ticket_number', 'client_name', 'contact_name'])),
    arrayTransform(z.enum(['title', 'ticket_number', 'client_name', 'contact_name']))
  ]).optional(),
  status_ids: z.union([
    z.array(uuidSchema),
    arrayTransform(uuidSchema)
  ]).optional(),
  priority_ids: z.union([
    z.array(uuidSchema),
    arrayTransform(uuidSchema)
  ]).optional(),
  client_ids: z.union([
    z.array(uuidSchema),
    arrayTransform(uuidSchema)
  ]).optional(),
  assigned_to_ids: z.union([
    z.array(uuidSchema),
    arrayTransform(uuidSchema)
  ]).optional(),
  include_closed: booleanTransform.prefault("false"),
  limit: z.string().transform(val => parseInt(val)).pipe(z.number().min(1).max(100)).prefault('25')
});

// Ticket export schema
export const ticketExportQuerySchema = z.object({
  format: z.enum(['csv', 'json', 'xlsx']).optional().default('csv'),
  include_closed: booleanTransform.prefault("false"),
  include_comments: booleanTransform.prefault("false"),
  date_range: z.enum(['today', 'week', 'month', 'quarter', 'year', 'custom']).optional(),
  start_date: z.string().datetime().optional(),
  end_date: z.string().datetime().optional(),
  fields: z.array(z.string()).optional()
});

// Ticket metrics schema
export const ticketMetricsQuerySchema = z.object({
  period: z.enum(['day', 'week', 'month', 'quarter', 'year']).optional().default('month'),
  start_date: z.string().datetime().optional(),
  end_date: z.string().datetime().optional(),
  group_by: z.enum(['status', 'priority', 'category', 'board', 'assignee', 'client']).optional()
});

// Asset ticket creation schema
export const createTicketFromAssetSchema = z.object({
  title: z.string().min(1, 'Title is required').max(255),
  priority_id: uuidSchema,
  status_id: uuidSchema,
  board_id: uuidSchema,
  asset_id: uuidSchema,
  client_id: uuidSchema,
  description: z.string().optional(),
  contact_name_id: uuidSchema.optional(),
  // FR-F2: an explicit pick wins; omitted means "inherit from the asset".
  billing_profile_id: uuidSchema.nullable().optional(),
  category_id: uuidSchema.optional(),
  ...ticketNotificationSuppressionSchema,
}).superRefine(validateTicketNotificationSuppression);

// Link an asset to a ticket (POST /api/v1/tickets/{id}/assets).
export const linkTicketAssetSchema = z.object({
  asset_id: uuidSchema,
  relationship_type: z.string().min(1).optional(),
  notes: z.string().optional()
});

// Add an additional agent to a ticket (POST /api/v1/tickets/{id}/agents).
export const addTicketAgentSchema = z.object({
  user_id: uuidSchema,
  role: z.string().trim().min(1).max(50).optional(),
  ...ticketNotificationSuppressionSchema,
}).superRefine(validateTicketNotificationSuppression);

const ticketAgentSchema = z.object({
  user_id: uuidSchema,
  first_name: z.string().nullable(),
  last_name: z.string().nullable(),
  email: z.string().nullable()
});

// GET /api/v1/tickets/{id}/agents response.
export const ticketAgentsResponseSchema = z.object({
  ticket_id: uuidSchema,
  primary_agent: ticketAgentSchema.nullable(),
  additional_agents: z.array(ticketAgentSchema.extend({
    assignment_id: uuidSchema,
    role: z.string().nullable(),
    assigned_at: z.union([z.string(), z.date()]).nullable()
  }))
});

// Ticket watchers (/api/v1/tickets/{id}/watchers). Email is the public key,
// matched case-insensitively; internal row ids are never exposed.
const watcherEmailSchema = z.string().trim().email().max(320);

export const addTicketWatcherSchema = z.object({
  contact_id: uuidSchema.optional(),
  user_id: uuidSchema.optional(),
  email: watcherEmailSchema.optional(),
  name: z.string().trim().min(1).max(255).optional(),
  active: z.boolean().optional(),
  // Request-scoped: suppress the notification this write would send. Never stored.
  silent: z.boolean().optional(),
}).refine(
  (data) => [data.contact_id, data.user_id, data.email].filter((value) => value !== undefined).length === 1,
  { message: 'Provide exactly one of contact_id, user_id or email' }
);

export const updateTicketWatcherSchema = z.object({
  email: watcherEmailSchema,
  active: z.boolean(),
  silent: z.boolean().optional(),
});

export const removeTicketWatcherQuerySchema = z.object({
  email: watcherEmailSchema,
  silent: z.enum(['true', 'false']).optional().transform((value) => value === 'true'),
});

export const ticketWatcherSchema = z.object({
  email: z.string(),
  name: z.string().nullable(),
  active: z.boolean(),
  entity_type: z.enum(['user', 'contact']).nullable(),
  entity_id: uuidSchema.nullable(),
  source: z.string().nullable(),
});

export const ticketWatchersResponseSchema = z.array(ticketWatcherSchema);

// Assign a team to a ticket (PUT /api/v1/tickets/{id}/team).
export const assignTicketTeamSchema = z.object({
  team_id: uuidSchema,
  ...ticketNotificationSuppressionSchema
}).superRefine(validateTicketNotificationSuppression);

// Remove a ticket's team (DELETE /api/v1/tickets/{id}/team). `mode` decides what
// happens to the additional agents the team assignment created.
export const removeTicketTeamSchema = z.object({
  mode: z.enum(['remove_all', 'keep_all', 'selective']).default('remove_all'),
  keep_user_ids: z.array(uuidSchema).optional()
}).refine(
  (data) => data.mode !== 'selective' || (data.keep_user_ids?.length ?? 0) > 0,
  { path: ['keep_user_ids'], message: 'keep_user_ids is required when mode is selective' }
);

// Export types for TypeScript
export type CreateTicketData = z.infer<typeof createTicketSchema>;
export type UpdateTicketData = z.infer<typeof updateTicketSchema>;
export type TicketFilterData = z.infer<typeof ticketFilterSchema>;
export type TicketResponse = z.infer<typeof ticketResponseSchema>;
export type TicketWithDetailsResponse = z.infer<typeof ticketWithDetailsResponseSchema>;
export type CreateTicketCommentData = z.infer<typeof createTicketCommentSchema>;
export type TicketCommentResponse = z.infer<typeof ticketCommentResponseSchema>;
export type TicketSearchData = z.infer<typeof ticketSearchSchema>;
export type TicketExportQuery = z.infer<typeof ticketExportQuerySchema>;
export type TicketMetricsQuery = z.infer<typeof ticketMetricsQuerySchema>;
export type CreateTicketFromAssetData = z.infer<typeof createTicketFromAssetSchema>;
export type LinkTicketAssetData = z.infer<typeof linkTicketAssetSchema>;
export type AddTicketAgentData = z.infer<typeof addTicketAgentSchema>;
export type TicketAgentsResponse = z.infer<typeof ticketAgentsResponseSchema>;
export type AssignTicketTeamData = z.infer<typeof assignTicketTeamSchema>;
export type RemoveTicketTeamData = z.infer<typeof removeTicketTeamSchema>;
export type AddTicketWatcherData = z.infer<typeof addTicketWatcherSchema>;
export type UpdateTicketWatcherData = z.infer<typeof updateTicketWatcherSchema>;
