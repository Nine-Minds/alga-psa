import { historicalTimestamp } from '../lib/tickets/historicalTimestamp';
import { validateHistoricalDates, validateHistoricalStatus } from '../lib/tickets/historicalTicket';
import { prepareTicketResourceReassignment } from '@alga-psa/db/reassignTicketResources';
import { dropTicketTeamOnUnassignment, prepareTicketTeamAssignment, applyTicketTeamColumnChange } from '../services/tickets/teamAssignmentCore';
import { assertImplicitTeamAssignmentUnlocked } from '../lib/tickets/assertImplicitTeamAssignmentUnlocked';
import { persistCommentPublication, resolveCommentAuthorDisplay } from '../lib/ticketCommentAttachments';
/**
 * Shared Ticket Model - Core business logic for ticket operations
 * This model contains the essential ticket business logic extracted from
 * server actions and used by both server actions and workflow actions.
 */

import { reconcileCommentAttachments } from '../lib/ticketCommentAttachments';
import { Knex } from 'knex';
import { ticketUpdateStamp } from '../lib/tickets/ticketUpdateStamp';
import { tenantDb } from '@alga-psa/db';
import { recordSeatTicketCreated, recordTicketAssigneeChange, releaseSeatTicketOnMove } from '@alga-psa/db';
import { applyCommentResponseState, announcerFor } from '../lib/tickets/responseState';
import { maybeReopenBundleMasterFromChildReply, type BundleMasterReopenGate } from '../lib/tickets/bundleReopen';
import { historicalCommentViolation, type HistoricalCommentViolation } from '../lib/tickets/historicalComment';
import {
  nativeReplyAudience,
  nativeThreadAudience,
  type NativeCommentAudience,
} from '../lib/commentAudience';
import { type ContentAudienceReader } from '../lib/contentAudience';
import { publishCommentEvent } from '@alga-psa/db/commentEventRegistry';
import { assertHumanWorkAssignee } from '../lib/humanWork/assertHumanWorkAssignee';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import type { IEventPublisher, ITicket } from '@alga-psa/types';
import { resolveTicketEventActor } from '@alga-psa/event-schemas';
import { isSilentTicketCreation, isTicketCreationWithPayloadExtras, type TicketCreationEvents } from '../lib/tickets/ticketLifecycleEvents';
import { applyMatchingChecklistTemplates } from '../lib/ticketChecklists';
import { ticketStatusClockPatch } from '../lib/ticketStatusClock';
import { prepareCommentEmailRecipients } from '../lib/tickets/commentEmailRecipients';
import { loadTicketRequesterIdentity, resolveTicketRequesterLabel } from '../lib/ticketRequesterDisplay';
import { SharedNumberingService } from '../services/numberingService';
import { applyBoardDefaultWatchers } from '../lib/tickets/boardDefaultWatchers';
import { prepareBoardDefaultTeam, resolveBoardDefaultRouting } from '../lib/tickets/boardDefaultRouting';
import { TicketWatcherService } from '../services/tickets/ticketWatcherService';
import { parseTicketWatchListAttributes } from '../lib/tickets/watchList';
import { resolveAssetBillingProfileId } from './assetBillingProfileModel';
import { resolveAssetTicketContactOptions } from './assetTicketContactModel';
import { resolveContactLocationId, shouldResolveContactLocation } from './contactLocation';
import {
  BoardFieldRuleError,
  prepareTicketCreateFields,
  prepareTicketFieldPatch,
  type BoardFieldPolicy,
} from '../lib/tickets/boardFieldRules';
import {
  recordBoardFieldFallback,
  type BoardFieldSelection,
} from '../lib/tickets/boardFieldFallbackTrace';
import { buildTicketCommentAddedPayload, buildTicketModelChanges } from '../lib/tickets/ticketWorkflowEventPayloads';
import {
  prepareTicketContactGroupPatch,
  recordTicketContactGroupChange,
  resolveTicketContactGroupForCreate,
} from '../lib/tickets/ticketContactGroup';
import { TICKET_ACTIVITY_SOURCE, recordTicketUpdateActivity, type TicketActivityContext } from '../lib/ticketActivity';
import { buildCuratedTicketDiff, changedPatchColumns, hasCuratedChanges } from '../lib/ticketActivity/curatedTicketDiff';

// LEVERAGE: pattern ticket-origins-duplicate — copy of TICKET_ORIGINS in @alga-psa/types (shared cannot import types); keep both in sync
const TICKET_ORIGINS = {
  INTERNAL: 'internal',
  CLIENT_PORTAL: 'client_portal',
  INBOUND_EMAIL: 'inbound_email',
  API: 'api',
  RECURRING: 'recurring',
} as const;

/** The activity source that matches how the ticket arrived. */
function ticketActivitySourceForOrigin(origin?: string | null, source?: string | null): string {
  if (origin === TICKET_ORIGINS.INBOUND_EMAIL || source === 'email') return TICKET_ACTIVITY_SOURCE.INBOUND_EMAIL;
  if (source === 'workflow') return TICKET_ACTIVITY_SOURCE.WORKFLOW;
  if (origin === TICKET_ORIGINS.CLIENT_PORTAL) return TICKET_ACTIVITY_SOURCE.CLIENT_PORTAL;
  if (origin === TICKET_ORIGINS.API) return TICKET_ACTIVITY_SOURCE.API;
  return TICKET_ACTIVITY_SOURCE.SYSTEM;
}

// =============================================================================
// VALIDATION SCHEMAS
// =============================================================================

// Core ticket form validation schema extracted from server actions
export const ticketFormSchema = z.object({
  title: z.string().min(1, 'Title is required'),
  board_id: z.string().guid('Board ID must be a valid UUID'),
  client_id: z.string().guid('Client ID must be a valid UUID'),
  location_id: z.string().guid('Location ID must be a valid UUID').nullable().optional(),
  contact_name_id: z.string().guid('Contact ID must be a valid UUID').nullable(),
  status_id: z.string().guid('Status ID must be a valid UUID'),
  assigned_to: z.string().guid('Assigned to must be a valid UUID').nullable(),
  priority_id: z.string().guid('Priority ID must be a valid UUID').nullable(), // Required - used for both custom and ITIL priorities
  description: z.string(),
  category_id: z.string().guid('Category ID must be a valid UUID').nullable(),
  subcategory_id: z.string().guid('Subcategory ID must be a valid UUID').nullable(),
  // ITIL-specific fields (for UI calculation only)
  itil_impact: z.number().int().min(1).max(5).optional(),
  itil_urgency: z.number().int().min(1).max(5).optional(),
});

// Ticket creation from asset schema
export const createTicketFromAssetSchema = z.object({
  title: z.string().min(1, 'Title is required'),
  description: z.string(),
  priority_id: z.string().guid('Priority ID must be a valid UUID'),
  status_id: z.string().guid('Status ID must be a valid UUID'),
  board_id: z.string().guid('Board ID must be a valid UUID'),
  asset_id: z.string().guid('Asset ID must be a valid UUID'),
  client_id: z.string().guid('Client ID must be a valid UUID'),
  // FR-E8: the asset's assignee, or a shared workspace's single user.
  contact_name_id: z.string().guid('Contact ID must be a valid UUID').nullable().optional(),
  // As in CreateTicketInput: omitted takes the client's default group, null means none.
  contact_group_id: z.string().guid('Contact group ID must be a valid UUID').nullable().optional(),
  // FR-F2: an explicit pick wins; omitted means "inherit from the asset".
  billing_profile_id: z.string().guid('Billing profile ID must be a valid UUID').nullable().optional()
});

// Complete ticket schema for validation
export const ticketSchema = z.object({
  tenant: z.string().guid().optional(),
  ticket_id: z.string().guid(),
  ticket_number: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  // Optional classification references. Nullable so a create that omits them
  // still validates; retained here so the shared create parse cannot silently
  // strip supplied values before the insert.
  severity_id: z.string().guid().nullable().optional(),
  urgency_id: z.string().guid().nullable().optional(),
  impact_id: z.string().guid().nullable().optional(),
  board_id: z.string().guid(),
  client_id: z.string().guid(),
  location_id: z.string().guid().nullable().optional(),
  billing_profile_id: z.string().guid().nullable().optional(),
  contact_name_id: z.string().guid().nullable(),
  contact_group_id: z.string().guid().nullable().optional(),
  status_id: z.string().guid(),
  category_id: z.string().guid().nullable(),
  subcategory_id: z.string().guid().nullable(),
  entered_by: z.string().guid().nullable(),
  updated_by: z.string().guid().nullable(),
  closed_by: z.string().guid().nullable(),
  assigned_to: z.string().guid().nullable(),
  assigned_team_id: z.string().guid().nullable().optional(),
  entered_at: z.string().nullable(),
  updated_at: z.string().nullable(),
  closed_at: z.string().nullable(),
  // Only written by historical creation (`CreateTicketInput.historical`).
  is_closed: z.boolean().optional(),
  due_date: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  ticket_origin: z.string().nullable().optional(),
  attributes: z.record(z.string(), z.unknown()).nullable(),
  email_metadata: z.unknown().nullable().optional(),
  priority_id: z.string().guid().nullable().optional(), // Optional for ITIL tickets
  response_state: z.enum(['awaiting_client', 'awaiting_internal']).nullable().optional(),
  // ITIL-specific fields
  itil_impact: z.number().int().min(1).max(5).nullable().optional(),
  itil_urgency: z.number().int().min(1).max(5).nullable().optional(),
  itil_priority_level: z.number().int().min(1).max(5).nullable().optional(),
  itil_category: z.string().nullable().optional(),
  itil_subcategory: z.string().nullable().optional(),
  // Provenance for a ticket created via "Duplicate". Create-only; no FK.
  duplicated_from_ticket_id: z.string().guid().nullable().optional(),
  // Provenance for a ticket created from a ticket template. Create-only; no FK.
  created_from_template_id: z.string().guid().nullable().optional()
});

// Ticket update schema. Classification references (severity/urgency/impact)
// are create-only in this model: they are declared on `ticketSchema` so create
// parsing retains them, but update must keep its existing accepted-request set.
export const ticketUpdateSchema = ticketSchema.partial().omit({
  tenant: true,
  ticket_id: true,
  ticket_number: true,
  entered_by: true,
  entered_at: true,
  severity_id: true,
  urgency_id: true,
  impact_id: true,
  duplicated_from_ticket_id: true,
  is_closed: true,
  created_from_template_id: true,
  // D8: the ITIL level is the level of the ticket's priority, read from the priority row, so no
  // caller (workflow `update_fields`, inbound webhook update) may send it.
  itil_priority_level: true,
});

// Comment validation schema
export const createCommentSchema = z.object({
  ticket_id: z.string().guid('Ticket ID must be a valid UUID'),
  content: z.string().min(1, 'Comment content is required'),
  parent_comment_id: z.string().guid('Parent comment ID must be a valid UUID').optional(),
  is_internal: z.boolean().optional(),
  // Names who may read a shared-work comment; native tenants never need it (see nativeThreadAudience).
  collaboration_audience: z.enum(['requester', 'shared_it', 'organization_private']).optional(),
  is_resolution: z.boolean().optional(),
  is_system_generated: z.boolean().optional(),
  author_type: z.enum(['internal', 'contact', 'system']).optional(),
  author_id: z.string().guid('Author ID must be a valid UUID').optional(),
  contact_id: z.string().guid('Contact ID must be a valid UUID').optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  emailRecipients: z.object({
    cc: z.array(z.string()).optional(),
    bcc: z.array(z.string()).optional(),
  }).optional(),
});

// =============================================================================
// INTERFACES
// =============================================================================

type ResolvedTicketCandidate = {
  contact_group_id?: string | null;
  inheritedContactGroupId?: string;
  location_id?: string | null;
  client_id?: string;
  board_id?: string;
  contact_name_id?: string | null;
  billing_profile_id: string | null;
  assigned_to?: string | null;
  assigned_team_id: string | null;
};

export interface CreateTicketOptions {
  /** A submission to link after ticket insertion, in the ticket creation transaction. */
  serviceRequestSubmissionId?: string;
  /** Reevaluate a server-resolved assignee under the caller's candidate policy. */
  authorizeAssignee?: (assigneeId: string, teamId?: string) => Promise<void>;
  /** Authorize the values this transaction resolved for the ticket being created. */
  authorizeCandidate?: (candidate: ResolvedTicketCandidate) => Promise<void>;
}

export interface CreateTicketInput {
  title: string;
  description?: string;
  client_id?: string;
  contact_id?: string; // Note: Maps to contact_name_id in database
  /**
   * A contact group of the ticket's client, next to the requester and never instead of one.
   * undefined = nobody said (the client's default group applies, if the board allows it); null = explicitly none.
   */
  contact_group_id?: string | null;
  /** undefined = nobody said (resolved from the contact); null = explicitly none. */
  location_id?: string | null;
  /**
   * Billing profile the ticket's work is attributed to. A soft default, never
   * required: a technician who ignores it still produces a correctly attributed
   * charge in the common case (decision D3, F049/F050).
   */
  billing_profile_id?: string | null;
  status_id?: string;
  assigned_to?: string | null;
  assigned_team_id?: string | null;
  priority_id?: string;
  category_id?: string;
  subcategory_id?: string;
  board_id?: string;
  source?: string;
  ticket_origin?: string;
  entered_by?: string;
  email_metadata?: any;
  attributes?: Record<string, any>;
  // Additional fields for server compatibility
  url?: string;
  severity_id?: string;
  urgency_id?: string;
  impact_id?: string;
  updated_by?: string;
  closed_by?: string;
  // ITIL-specific fields (for UI calculation only)
  itil_impact?: number;
  itil_urgency?: number;
  closed_at?: string;
  is_closed?: boolean;
  due_date?: string;
  /** Source ticket this one was duplicated from (provenance, create-only). */
  duplicated_from_ticket_id?: string;
  /** Ticket template this one was created from (provenance, create-only). */
  created_from_template_id?: string;
  /**
   * Marks the ticket as an imported historical record: it is stored with the
   * supplied `entered_at` (instead of now) and, for a closed status, with
   * `is_closed`, `closed_at` and `closed_by`.
   *
   * Invariants enforced by `createTicket`:
   * - requires `silentTicketCreation(...)` as the event publisher, so a
   *   backdated ticket can never start SLA or fan out TICKET_CREATED;
   * - `entered_at` and `closed_at` are not in the future, and
   *   `entered_at <= closed_at`;
   * - a closed status requires `closed_at`; an open status rejects `closed_at`
   *   and `closed_by`.
   */
  historical?: HistoricalTicketInput;
}

export interface HistoricalTicketInput {
  entered_at: string;
  closed_at?: string | null;
  closed_by?: string | null;
}

export interface CreateTicketFromAssetInput {
  title: string;
  description: string;
  priority_id: string;
  status_id: string;
  board_id: string;
  asset_id: string;
  client_id: string;
  /** FR-E8: the asset's assignee, or a shared workspace's single user. */
  contact_name_id?: string | null;
  /** Omitted takes the client's default group; null means none. */
  contact_group_id?: string | null;
  /** FR-F3: the profile resolved from the asset (or its location). */
  billing_profile_id?: string | null;
}

export interface UpdateTicketInput {
  title?: string;
  url?: string;
  client_id?: string;
  location_id?: string | null;
  contact_name_id?: string | null;
  contact_group_id?: string | null;
  status_id?: string;
  board_id?: string;
  category_id?: string | null;
  subcategory_id?: string | null;
  updated_by?: string;
  closed_by?: string;
  assigned_to?: string | null;
  assigned_team_id?: string | null;
  updated_at?: string;
  closed_at?: string;
  due_date?: string | null;
  attributes?: Record<string, any>;
  priority_id?: string;
}

export interface ValidationOptions {
  skipLocationValidation?: boolean;
  skipCategoryValidation?: boolean;
  skipSubcategoryValidation?: boolean;
  skipStatusBoardValidation?: boolean;
  allowEmptyFields?: boolean;
  /**
   * R6. How a priority or category that does not fit the board is handled: `refuse` (the default)
   * throws a `BoardFieldRuleError` naming the field, `fallback` repairs the values — the board's
   * default priority, no category — so an automated path never loses the ticket. Every creation
   * path funnels through `createTicket`, so this is where the rule is applied once.
   */
  boardFieldPolicy?: BoardFieldPolicy;
}

export interface BusinessRuleResult {
  valid: boolean;
  error?: string;
}

export interface TicketValidationResult {
  valid: boolean;
  data?: any;
  errors?: string[];
}

export interface CreateCommentValidationInput {
  ticket_id: string;
  content: string;
  parent_comment_id?: string;
  is_internal?: boolean;
  collaboration_audience?: NativeCommentAudience;
  is_resolution?: boolean;
  is_system_generated?: boolean;
  author_type?: 'internal' | 'contact' | 'system';
  author_id?: string;
  contact_id?: string;
}

export interface CreateTicketOutput {
  ticket_id: string;
  ticket_number: string;
  title: string;
  client_id?: string;
  contact_id?: string; // Note: Mapped from contact_name_id
  status_id?: string;
  priority_id?: string;
  board_id?: string;
  url?: string | null;
  severity_id?: string | null;
  urgency_id?: string | null;
  impact_id?: string | null;
  entered_at: string;
  tenant: string;
}

export interface CreateCommentInput {
  ticket_id: string;
  content: string;
  parent_comment_id?: string;
  is_internal?: boolean;
  is_resolution?: boolean;
  is_system_generated?: boolean;
  author_type?: 'internal' | 'contact' | 'system';
  author_id?: string;
  contact_id?: string;
  metadata?: Record<string, any>;
  /**
   * One-off Cc/Bcc for this comment's outbound email. Persisted into
   * `metadata.email_recipients`; rejected on internal comments.
   */
  emailRecipients?: { cc?: string[]; bcc?: string[] };
  /** Who may read this comment (see `nativeThreadAudience`). */
  collaboration_audience?: NativeCommentAudience;
  /** The author's organization when the caller admits seat principals (see `NativeCommentAuthor`). */
  audience_author?: ContentAudienceReader | null;
  /**
   * Marks the comment as an imported record, whatever stamp it ends up with:
   * it never moves the ticket's response state, so an import can neither start
   * nor satisfy an SLA first-response clock and never publishes
   * TICKET_RESPONSE_STATE_CHANGED. Silence is a property of the import, not of
   * the date: a source comment whose stamp is unusable (so `historical` is
   * dropped) and a source that carries no dates at all are just as silent.
   */
  imported?: boolean;
  /**
   * Stores the comment with its source timestamp instead of now. An author who
   * is neither an Alga user nor a contact keeps their source name through
   * `retained_attribution`. Implies `imported`.
   *
   * Invariants (shared with the REST historical path through
   * `historicalCommentViolation`): the stamp is a real instant, not in the
   * future, not before the ticket's `entered_at`, and not before the parent
   * comment's `created_at`.
   */
  historical?: HistoricalCommentInput;
  /**
   * Retained attribution for an author with no Alga identity: the owner-local
   * `collaboration_actor_references` row plus its name snapshot, rendered as
   * "Name (Organization)". Requires `author_type: 'internal'` with no
   * `author_id` and no `contact_id`, as the comments collaboration-actor
   * CHECK does.
   */
  retained_attribution?: RetainedCommentAttribution;
  /**
   * Explicitly opt into reopening a closed bundle master when this public,
   * non-opening reply lands on a bundled child ticket (`reopen_on_child_reply`).
   * Default false so automated workflow comments, webhooks, and system notes
   * never reopen a closed master; only inbound-email replies opt in.
   */
  reopenBundleMasterOnChildReply?: boolean;
  /** Consulted only when that master would otherwise reopen. */
  bundleMasterReopenGate?: BundleMasterReopenGate;
}

export interface HistoricalCommentInput {
  created_at: string;
}

export interface RetainedCommentAttribution {
  actor_reference_id: string;
  actor_display_name: string;
  actor_organization_name: string;
}

export interface CreateCommentOutput {
  comment_id: string;
  ticket_id: string;
  content: string;
  author_type: string;
  /** Final stored visibility (may differ from the requested flag; see D1). */
  is_internal: boolean;
  created_at: string;
}

// =============================================================================
// DEPENDENCY INJECTION INTERFACES
// =============================================================================

// IEventPublisher is imported from @alga-psa/types

/**
 * Interface for analytics tracking using dependency injection pattern
 * This allows different contexts to provide their own analytics implementations
 */
export interface IAnalyticsTracker {
  trackTicketCreated(data: {
    ticket_type: string;
    priority_id?: string;
    has_description: boolean;
    has_category: boolean;
    has_subcategory: boolean;
    is_assigned: boolean;
    board_id?: string;
    created_via: string;
    has_asset?: boolean;
    metadata?: Record<string, any>;
  }, userId?: string): Promise<void>;

  trackTicketUpdated(data: {
    ticket_id: string;
    changes: string[];
    updated_via: string;
    metadata?: Record<string, any>;
  }, userId?: string): Promise<void>;

  trackCommentCreated(data: {
    ticket_id: string;
    is_internal: boolean;
    is_resolution: boolean;
    author_type: string;
    created_via: string;
    metadata?: Record<string, any>;
  }, userId?: string): Promise<void>;

  trackFeatureUsage(feature: string, userId?: string, metadata?: Record<string, any>): Promise<void>;
}

// =============================================================================
// RETRY LOGIC FOR DEADLOCK HANDLING
// =============================================================================

/**
 * Retry function for handling database deadlocks
 * This matches the pattern used in server actions
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  maxRetries: number = 3,
  delayMs: number = 100
): Promise<T> {
  let lastError: Error | undefined;
  
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error as Error;
      
      // Check if it's a deadlock error
      const isDeadlock = lastError.message.includes('deadlock') || 
                        lastError.message.includes('Deadlock') ||
                        (lastError as any).code === 'ER_LOCK_DEADLOCK' ||
                        (lastError as any).code === '40P01'; // PostgreSQL deadlock code
      
      if (!isDeadlock || attempt === maxRetries - 1) {
        throw lastError;
      }
      
      // Wait before retrying with exponential backoff
      const delay = delayMs * Math.pow(2, attempt);
      await new Promise(resolve => setTimeout(resolve, delay));
      
      console.warn(`Retrying operation due to deadlock, attempt ${attempt + 1}/${maxRetries}`);
    }
  }
  
  throw lastError || new Error('Retry operation failed');
}

// =============================================================================
// VALIDATION HELPER FUNCTIONS
// =============================================================================

/**
 * Validates form data using the provided schema
 */
export function validateData<T>(schema: z.ZodSchema<T>, data: unknown): T {
  try {
    return schema.parse(data);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const errorMessages = error.issues.map(err => `${err.path.join('.')}: ${err.message}`).join(', ');
      throw new Error(`Validation failed: ${errorMessages}`);
    }
    throw error;
  }
}

/**
 * Cleans empty string values to null for nullable fields
 */
export function cleanNullableFields(data: Record<string, any>): Record<string, any> {
  const cleaned = { ...data };
  const nullableFields = ['contact_name_id', 'contact_group_id', 'category_id', 'subcategory_id', 'location_id', 'assigned_to', 'assigned_team_id'];
  
  for (const field of nullableFields) {
    if (cleaned[field] === '') {
      cleaned[field] = null;
    }
  }
  
  return cleaned;
}

// =============================================================================
// CREATE ROW FIELD HANDLING
// =============================================================================

/**
 * Columns `TicketModel.createTicket` derives from `CreateTicketInput`.
 *
 * Generated identity/timestamp columns (`ticket_id`, `tenant`,
 * `ticket_number`, `entered_at`, `updated_at`) are deliberately absent: they
 * stay under model control. The only way to move `entered_at` is the explicit
 * `historical` input, which the model validates and applies itself.
 * `is_closed`, `closed_at` and `closed_by` are written only from `historical`.
 */
export const INPUT_DRIVEN_TICKET_COLUMNS = [
  'title',
  'url',
  'client_id',
  'contact_name_id',
  'contact_group_id',
  'location_id',
  'billing_profile_id',
  'status_id',
  'assigned_to',
  'assigned_team_id',
  'priority_id',
  'category_id',
  'subcategory_id',
  'board_id',
  'source',
  'ticket_origin',
  'entered_by',
  'email_metadata',
  'attributes',
  'severity_id',
  'urgency_id',
  'impact_id',
  'itil_impact',
  'itil_urgency',
  'due_date',
  'duplicated_from_ticket_id',
  'created_from_template_id',
  'is_closed',
  'closed_at',
  'closed_by',
] as const;

type InputDrivenTicketColumn = (typeof INPUT_DRIVEN_TICKET_COLUMNS)[number];

/** Everything a resolver may read while assembling an input-driven row. */
type TicketCreateRowContext = {
  cleanedInput: CreateTicketInput;
  /** Whether the (historical) ticket's status is a closed status. */
  historicalStatusIsClosed?: boolean;
  resolvedBillingProfileId: string | null;
  attributes: Record<string, unknown> | null;
};

/**
 * How one `CreateTicketInput` key becomes (or deliberately does not become) a
 * ticket column: `column` copies the key straight through, `resolve` derives
 * one or more columns, and `excluded` records an intentional non-persisted
 * field together with the reason.
 */
type TicketCreateFieldHandling =
  | {
      kind: 'column';
      column: InputDrivenTicketColumn;
      /**
       * When true, only `null`/`undefined` become SQL NULL (`??`); an empty
       * string is preserved so it reaches validation and the insert exactly
       * as supplied. The default keeps the model's existing `||` "unset"
       * semantics for the other nullable string columns.
       */
      nullish?: boolean;
    }
  | {
      kind: 'resolve';
      build: (ctx: TicketCreateRowContext) => Partial<Record<InputDrivenTicketColumn, unknown>>;
    }
  | { kind: 'excluded'; reason: string };

/**
 * Exhaustive field-handling declaration for `CreateTicketInput`.
 *
 * The `-?` modifier removes the optionality carried by `CreateTicketInput`'s
 * optional keys, so every key must have an explicit entry and a newly added
 * input key is a compile error until it is classified, rather than an entry
 * that may silently be omitted. This declaration drives row construction in
 * `buildTicketCreateRow`; it is not a detached list of names.
 */
const CREATE_TICKET_FIELD_HANDLING: { [K in keyof CreateTicketInput]-?: TicketCreateFieldHandling } = {
  title: { kind: 'column', column: 'title' },
  description: { kind: 'excluded', reason: 'merged into attributes.description' },
  client_id: { kind: 'column', column: 'client_id' },
  contact_id: {
    kind: 'resolve',
    build: ({ cleanedInput }) => ({ contact_name_id: cleanedInput.contact_id || null }),
  },
  contact_group_id: { kind: 'column', column: 'contact_group_id', nullish: true },
  location_id: { kind: 'column', column: 'location_id' },
  billing_profile_id: {
    kind: 'resolve',
    build: ({ resolvedBillingProfileId }) => ({ billing_profile_id: resolvedBillingProfileId }),
  },
  status_id: { kind: 'column', column: 'status_id' },
  assigned_to: { kind: 'column', column: 'assigned_to' },
  assigned_team_id: { kind: 'excluded', reason: 'applied through the team assignment core after insert' },
  priority_id: { kind: 'column', column: 'priority_id' },
  category_id: { kind: 'column', column: 'category_id' },
  subcategory_id: { kind: 'column', column: 'subcategory_id' },
  board_id: { kind: 'column', column: 'board_id' },
  source: { kind: 'column', column: 'source' },
  ticket_origin: {
    kind: 'resolve',
    build: ({ cleanedInput }) => ({ ticket_origin: cleanedInput.ticket_origin || TICKET_ORIGINS.INTERNAL }),
  },
  entered_by: { kind: 'column', column: 'entered_by' },
  email_metadata: {
    kind: 'resolve',
    build: ({ cleanedInput }) => ({
      email_metadata: cleanedInput.email_metadata ? JSON.stringify(cleanedInput.email_metadata) : null,
    }),
  },
  attributes: { kind: 'resolve', build: ({ attributes }) => ({ attributes }) },
  url: { kind: 'column', column: 'url', nullish: true },
  severity_id: { kind: 'column', column: 'severity_id', nullish: true },
  urgency_id: { kind: 'column', column: 'urgency_id', nullish: true },
  impact_id: { kind: 'column', column: 'impact_id', nullish: true },
  updated_by: { kind: 'excluded', reason: 'create leaves updated_by unset; set on update' },
  closed_by: { kind: 'excluded', reason: 'tickets are created open; historical closes go through `historical`' },
  itil_impact: { kind: 'column', column: 'itil_impact' },
  itil_urgency: { kind: 'column', column: 'itil_urgency' },
  closed_at: { kind: 'excluded', reason: 'tickets are created open; historical closes go through `historical`' },
  is_closed: { kind: 'excluded', reason: 'tickets are created open; historical closes go through `historical`' },
  due_date: { kind: 'column', column: 'due_date' },
  duplicated_from_ticket_id: { kind: 'column', column: 'duplicated_from_ticket_id', nullish: true },
  created_from_template_id: { kind: 'column', column: 'created_from_template_id', nullish: true },
  // `historical.entered_at` is applied to the base row by createTicket; this
  // entry derives the closed columns, only for a ticket in a closed status.
  historical: {
    kind: 'resolve',
    build: ({ cleanedInput, historicalStatusIsClosed }) => {
      const historical = cleanedInput.historical;
      if (!historical || !historicalStatusIsClosed) return {};
      return {
        is_closed: true,
        closed_at: historical.closed_at ?? null,
        closed_by: historical.closed_by ?? null,
      };
    },
  },
};

type TicketCreateRowBase = {
  ticket_id: string;
  tenant: string;
  ticket_number: string;
  entered_at: string;
  updated_at: string;
};

/**
 * Assembles the insert row from the generated base columns plus every
 * input-driven column named by `CREATE_TICKET_FIELD_HANDLING`. Columns use
 * `|| null` by default so an empty string keeps the model's existing "unset"
 * semantics; the `nullish` flag switches a column to `?? null`, preserving a
 * supplied empty string so final validation (UUID, etc.) can reject it
 * instead of silently turning it into NULL.
 */
export function buildTicketCreateRow(
  base: TicketCreateRowBase,
  ctx: TicketCreateRowContext,
): Record<string, unknown> {
  const row: Record<string, unknown> = { ...base };

  for (const key of Object.keys(CREATE_TICKET_FIELD_HANDLING) as (keyof CreateTicketInput)[]) {
    const handling = CREATE_TICKET_FIELD_HANDLING[key];
    switch (handling.kind) {
      case 'column':
        row[handling.column] = handling.nullish
          ? ctx.cleanedInput[key] ?? null
          : ctx.cleanedInput[key] || null;
        break;
      case 'resolve':
        Object.assign(row, handling.build(ctx));
        break;
      case 'excluded':
        break;
    }
  }

  return row;
}

/**
 * Message prefix for historical-input failures; the field path is embedded so
 * API callers can map the error to a 400 with a field path.
 */
export { HISTORICAL_TICKET_ERROR_PREFIX } from '../lib/tickets/historicalTicket';

/** Same contract for the comment side, so an importer can retry without the backdate. */
export const HISTORICAL_COMMENT_ERROR_PREFIX = 'Invalid historical comment';

function historicalCommentError(violation: HistoricalCommentViolation): Error {
  return new Error(`${HISTORICAL_COMMENT_ERROR_PREFIX} [${violation.field}]: ${violation.message}`);
}

// =============================================================================
// CORE TICKET MODEL
// =============================================================================

export class TicketModel {
  /**
   * Validates ticket creation input using extracted validation logic
   */
  static validateCreateTicketInput(input: CreateTicketInput): TicketValidationResult {
    try {
      // Basic required field validation
      if (!input.title || input.title.trim() === '') {
        return { valid: false, errors: ['Ticket title is required'] };
      }

      // Clean nullable fields (convert empty strings to null)
      const cleanedInput = cleanNullableFields(input);

      return { valid: true, data: cleanedInput };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Validation failed']
      };
    }
  }

  /**
   * Validates ticket form data using server action validation logic
   */
  static validateTicketFormData(formData: Record<string, any>): TicketValidationResult {
    try {
      const validatedData = validateData(ticketFormSchema, formData);
      return { valid: true, data: validatedData };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Form validation failed']
      };
    }
  }

  /**
   * Validates ticket creation from asset using server action validation logic
   */
  static validateCreateTicketFromAssetData(data: CreateTicketFromAssetInput): TicketValidationResult {
    try {
      const validatedData = validateData(createTicketFromAssetSchema, data);
      return { valid: true, data: validatedData };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Asset ticket validation failed']
      };
    }
  }

  /**
   * Validates ticket update data using server action validation logic
   */
  static validateUpdateTicketData(data: UpdateTicketInput): TicketValidationResult {
    try {
      const validatedData = validateData(ticketUpdateSchema, data);
      return { valid: true, data: validatedData };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Update validation failed']
      };
    }
  }

  /**
   * Validates that a location belongs to the specified client
   */
  static async validateLocationBelongsToClient(
    locationId: string,
    clientId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<BusinessRuleResult> {
    try {
      const location = await tenantDb(trx, tenant).table('client_locations')
        .where({
          location_id: locationId,
          client_id: clientId
        })
        .first();
      
      if (!location) {
        return {
          valid: false,
          error: 'Invalid location: Location does not belong to the selected client'
        };
      }

      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        error: `Location validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      };
    }
  }

  /**
   * Validates that a subcategory belongs to the specified parent category
   */
  static async validateCategorySubcategoryRelationship(
    subcategoryId: string,
    categoryId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<BusinessRuleResult> {
    try {
      const subcategory = await tenantDb(trx, tenant).table('categories')
        .where({ category_id: subcategoryId })
        .first();

      if (subcategory && subcategory.parent_category !== categoryId) {
        return {
          valid: false,
          error: 'Invalid category combination: subcategory must belong to the selected parent category'
        };
      }

      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        error: `Category validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      };
    }
  }

  /**
   * Validates that a ticket status belongs to the selected board
   */
  static async validateStatusBelongsToBoard(
    statusId: string,
    boardId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<BusinessRuleResult> {
    try {
      const status = await tenantDb(trx, tenant).table('statuses')
        .where({
          status_id: statusId,
          board_id: boardId,
          status_type: 'ticket'
        })
        .first();

      if (!status) {
        return {
          valid: false,
          error: 'Invalid status: selected status does not belong to the selected board'
        };
      }

      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        error: `Status validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      };
    }
  }

  /**
   * Performs comprehensive business rule validation for ticket creation
   */
  static async validateBusinessRules(
    input: CreateTicketInput,
    tenant: string,
    trx: Knex.Transaction,
    options: ValidationOptions = {}
  ): Promise<BusinessRuleResult> {
    const errors: string[] = [];

    try {
      // Validate location belongs to client if both are provided
      if (!options.skipLocationValidation && input.location_id && input.client_id) {
        const locationResult = await this.validateLocationBelongsToClient(
          input.location_id,
          input.client_id,
          tenant,
          trx
        );
        if (!locationResult.valid && locationResult.error) {
          errors.push(locationResult.error);
        }
      }

      // Validate category/subcategory compatibility if both are provided
      if (!options.skipCategoryValidation && input.subcategory_id && input.category_id) {
        const categoryResult = await this.validateCategorySubcategoryRelationship(
          input.subcategory_id,
          input.category_id,
          tenant,
          trx
        );
        if (!categoryResult.valid && categoryResult.error) {
          errors.push(categoryResult.error);
        }
      }

      if (!options.skipStatusBoardValidation && input.status_id && input.board_id) {
        const statusResult = await this.validateStatusBelongsToBoard(
          input.status_id,
          input.board_id,
          tenant,
          trx
        );
        if (!statusResult.valid && statusResult.error) {
          errors.push(statusResult.error);
        }
      } else if (input.status_id && !input.board_id) {
        errors.push('Invalid status: board_id is required when selecting a ticket status');
      }

      if (errors.length > 0) {
        return {
          valid: false,
          error: errors.join('; ')
        };
      }

      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        error: `Business rule validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      };
    }
  }

  /**
   * R2/R4/R6 on a create: resolves the board-owned fields in place.
   *
   * A standard category of another board becomes this board's copy; Impact × Urgency decides the
   * priority on an ITIL board; a value that still does not fit is refused with a field error or
   * repaired, depending on the policy the caller passed (R6). A create without a board has no
   * board rule to apply.
   *
   * What the fall-back changed is written down by `recordBoardFieldFallback` after the row exists;
   * the caller keeps the values it configured, because this one resolves them in place.
   */
  static async applyBoardFieldRules(
    input: CreateTicketInput,
    tenant: string,
    trx: Knex.Transaction,
    policy: BoardFieldPolicy
  ): Promise<void> {
    if (!input.board_id) return;

    const prepared = await prepareTicketCreateFields(trx, tenant, {
      boardId: input.board_id,
      priorityId: input.priority_id ?? null,
      categoryId: input.category_id ?? null,
      subcategoryId: input.subcategory_id ?? null,
      itilImpact: input.itil_impact ?? null,
      itilUrgency: input.itil_urgency ?? null,
      policy,
    });

    const [problem] = prepared.problems;
    if (problem) throw new BoardFieldRuleError(problem);

    input.priority_id = prepared.priority_id ?? undefined;
    input.category_id = prepared.category_id ?? undefined;
    input.subcategory_id = prepared.subcategory_id ?? undefined;
    input.itil_impact = prepared.itil_impact ?? undefined;
    input.itil_urgency = prepared.itil_urgency ?? undefined;
  }

  /**
   * Create a new ticket with retry logic for deadlock handling
   */
  static async createTicketWithRetry(
    input: CreateTicketInput,
    tenant: string,
    trx: Knex.Transaction,
    validationOptions: ValidationOptions,
    eventPublisher: TicketCreationEvents,
    analyticsTracker?: IAnalyticsTracker,
    userId?: string,
    maxRetries: number = 3,
    options?: CreateTicketOptions
  ): Promise<CreateTicketOutput> {
    return withRetry(
      () => this.createTicket(input, tenant, trx, validationOptions, eventPublisher, analyticsTracker, userId, options),
      maxRetries
    );
  }

  /**
   * Create a new ticket with complete validation and business rule checking
   */
  /**
   * The soft default for a ticket's billing profile (F049, F051).
   *
   * Explicit choice → the location's default profile → unset. A profile that
   * belongs to a different client is rejected outright rather than silently
   * used: assignment decides which invoice a charge lands on, so a cross-client
   * value is a billing error, not a harmless mismatch.
   */
  static async resolveTicketBillingProfileId(
    input: Pick<CreateTicketInput, 'billing_profile_id' | 'client_id' | 'location_id'>,
    tenant: string,
    trx: Knex.Transaction,
  ): Promise<string | null> {
    if (!input.client_id) return null;
    const db = tenantDb(trx, tenant);

    if (input.billing_profile_id) {
      const profile = await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billing_profile_id })
        .forShare()
        .first('client_id', 'is_active');
      if (!profile || profile.client_id !== input.client_id) {
        throw new Error('Validation failed: billing profile does not belong to this client');
      }
      if (!profile.is_active) {
        throw new Error('Validation failed: billing profile is archived');
      }
      return input.billing_profile_id;
    }

    if (input.location_id) {
      const location = await db
        .table('client_locations')
        .where({ location_id: input.location_id })
        .first('default_billing_profile_id');
      if (location?.default_billing_profile_id) {
        return location.default_billing_profile_id as string;
      }
    }

    // Left unset deliberately: the resolution chain terminates at the client
    // default, so an unassigned ticket is still correctly attributed.
    return null;
  }

  static async createTicket(
    input: CreateTicketInput,
    tenant: string,
    trx: Knex.Transaction,
    validationOptions: ValidationOptions,
    eventPublisher: TicketCreationEvents,
    analyticsTracker?: IAnalyticsTracker,
    userId?: string,
    options?: CreateTicketOptions
  ): Promise<CreateTicketOutput> {
    if (!eventPublisher) {
      throw new Error(
        'TicketModel.createTicket requires an eventPublisher (or silentTicketCreation(reason)); refusing to create a ticket that would never publish TICKET_CREATED'
      );
    }
    // Validate required tenant
    if (!tenant) {
      throw new Error('Tenant is required');
    }

    // A historical ticket is backdated, so it must never start SLA or publish
    // TICKET_CREATED. Silence is enforced here, in the lowest layer.
    if (input.historical && !(isSilentTicketCreation(eventPublisher) && eventPublisher.kind === 'silent')) {
      throw new Error(
        'TicketModel.createTicket: `historical` tickets require silentTicketCreation(reason); refusing to backdate a ticket that would publish TICKET_CREATED'
      );
    }

    // Perform input validation
    const inputValidation = this.validateCreateTicketInput(input);
    if (!inputValidation.valid) {
      throw new Error(`Input validation failed: ${inputValidation.errors?.join('; ')}`);
    }

    const cleanedInput = {
      ...(inputValidation.data || input)
    };

    if (cleanedInput.contact_id) {
      const contact = await tenantDb(trx, tenant).table('contacts')
        .where({ contact_name_id: cleanedInput.contact_id }).forShare().first('client_id');
      if (!contact || contact.client_id !== cleanedInput.client_id) {
        throw new Error('Validation failed: Contact does not belong to the ticket client');
      }
    }

    if (!cleanedInput.status_id && cleanedInput.board_id) {
      cleanedInput.status_id = await this.getDefaultStatusId(tenant, trx, cleanedInput.board_id);
    }

    if (!cleanedInput.status_id) {
      throw new Error(
        cleanedInput.board_id
          ? 'No default ticket status configured for the selected board'
          : 'Validation failed: status_id is required'
      );
    }

    // The one ticket-location autofill rule, and therefore the one every creation path inherits:
    // REST v1 POST /tickets, mobile, the client portal, recurring generation and the MSP forms.
    // `undefined` means "nobody said", so the requester's own location answers it; `null` means the
    // operator chose None and is kept. The same-client check below then runs on the resolved value,
    // so a contact at another client still fails rather than quietly attaching a foreign site.
    if (shouldResolveContactLocation(cleanedInput)) {
      const resolvedLocationId = await resolveContactLocationId(trx, tenant, cleanedInput.contact_id as string);
      if (resolvedLocationId) {
        cleanedInput.location_id = resolvedLocationId;
      }
    }

    // The same two meanings of `undefined` and `null` for the contact group. An imported or
    // backdated ticket is a record of the past, so it never takes today's default.
    const recordsThePast = Boolean(input.historical)
      || (isSilentTicketCreation(eventPublisher) && eventPublisher.kind === 'silent');
    const selectedContactGroupId = cleanedInput.contact_group_id;
    cleanedInput.contact_group_id = await resolveTicketContactGroupForCreate(trx, tenant, {
      clientId: cleanedInput.client_id,
      boardId: cleanedInput.board_id,
      contactGroupId: recordsThePast ? selectedContactGroupId ?? null : selectedContactGroupId,
    });

    // R2/R4/R6 for every create path, applied once in the funnel they all reach. The policy says
    // whether a value that does not fit the board is refused (a person or API caller sees the
    // error) or repaired (nobody would).
    const boardFieldPolicy = validationOptions.boardFieldPolicy ?? 'refuse';
    // What the caller asked for, before the rules resolve the fields in place: the fall-back's
    // trace is written from this and the row, once the row exists.
    const configuredBoardFields: BoardFieldSelection = {
      priority_id: cleanedInput.priority_id ?? null,
      category_id: cleanedInput.category_id ?? null,
      subcategory_id: cleanedInput.subcategory_id ?? null,
    };
    await this.applyBoardFieldRules(cleanedInput, tenant, trx, boardFieldPolicy);

    // Perform business rule validation
    const businessRuleValidation = await this.validateBusinessRules(
      cleanedInput,
      tenant,
      trx,
      validationOptions
    );
    if (!businessRuleValidation.valid && businessRuleValidation.error) {
      throw new Error(businessRuleValidation.error);
    }

    const now = new Date();

    // Historical creation: validate the date/status invariants before taking a
    // ticket number.
    let enteredAt = now;
    let historicalStatusIsClosed = false;
    if (cleanedInput.historical) {
      const historical = cleanedInput.historical;
      const dates = validateHistoricalDates(historical, now);
      enteredAt = dates.enteredAt;
      const status = await tenantDb(trx, tenant)
        .table('statuses')
        .where({ status_id: cleanedInput.status_id })
        .first('is_closed');
      historicalStatusIsClosed = status?.is_closed === true;
      validateHistoricalStatus(historical, historicalStatusIsClosed);
    }

    // Soft-defaulted billing profile: an explicit choice wins, otherwise the
    // ticket's location supplies one, otherwise it stays unset and charge
    // attribution falls through to the client default. Ticket creation is never
    // blocked by this (F049, F050) — a resolution failure leaves the field null
    // rather than raising.
    const resolvedBillingProfileId = await this.resolveTicketBillingProfileId(
      cleanedInput,
      tenant,
      trx,
    );

    // Prepare attributes object - description goes into attributes.description
    const baseAttributes = { ...cleanedInput.attributes };
    if (cleanedInput.description) {
      baseAttributes.description = cleanedInput.description;
    }
    // Board default watchers are seeded in the creating transaction so the
    // watch list exists before TICKET_CREATED is published. Existing entries
    // (e.g. inbound To/Cc watchers) win over the defaults.
    const attributes: Record<string, unknown> =
      (await applyBoardDefaultWatchers(trx, tenant, cleanedInput.board_id, baseAttributes)) ?? {};
    const boardDefaults = await resolveBoardDefaultRouting(trx, tenant, cleanedInput);
    if (boardDefaults.assignedTo !== undefined) cleanedInput.assigned_to = boardDefaults.assignedTo;

    const ticketId = uuidv4();
    const defaultTeamId = boardDefaults.defaultTeamId;
    const prepareTeam = (id: string) => prepareTicketTeamAssignment(
      trx, tenant, userId ?? null, id, { ticket_id: ticketId, assigned_to: cleanedInput.assigned_to },
      { kind: 'ticket_draft', clientId: cleanedInput.client_id, boardId: cleanedInput.board_id, assignmentAccess: 'work' },
      !!(options?.authorizeAssignee || options?.authorizeCandidate),
    );
    const team = cleanedInput.assigned_team_id
      ? await prepareTeam(cleanedInput.assigned_team_id)
      : defaultTeamId
        ? await prepareBoardDefaultTeam(() => prepareTeam(defaultTeamId), {
            tenant, boardId: cleanedInput.board_id!, teamId: defaultTeamId,
          })
        : undefined;

    const assignedTo = team?.assignedTo ?? cleanedInput.assigned_to;
    if (team) await options?.authorizeAssignee?.(team.assignedTo, team.teamId);
    else if (boardDefaults.assignedTo !== undefined) await options?.authorizeAssignee?.(boardDefaults.assignedTo);
    await options?.authorizeCandidate?.({
      client_id: cleanedInput.client_id ?? undefined,
      board_id: cleanedInput.board_id ?? undefined,
      contact_name_id: cleanedInput.contact_id,
      contact_group_id: selectedContactGroupId,
      inheritedContactGroupId: selectedContactGroupId === undefined ? cleanedInput.contact_group_id ?? undefined : undefined,
      location_id: cleanedInput.location_id,
      billing_profile_id: resolvedBillingProfileId,
      assigned_to: assignedTo,
      assigned_team_id: team?.teamId ?? null,
    });

    // Single numbering entry point: applies the tenant's prefix, padding and
    // optional date format.
    const ticketNumber = await SharedNumberingService.getNextNumber('TICKET', { knex: trx, tenant });

    // Assemble the insert row through the exhaustive field-handling map so
    // every CreateTicketInput key is either persisted, transformed, or
    // explicitly excluded. Generated identity/timestamp columns stay here.
    const ticketData = buildTicketCreateRow(
      {
        ticket_id: ticketId,
        tenant,
        ticket_number: ticketNumber,
        entered_at: cleanedInput.historical ? historicalTimestamp(cleanedInput.historical.entered_at)! : enteredAt.toISOString(),
        updated_at: now.toISOString(),
      },
      {
        cleanedInput,
        historicalStatusIsClosed,
        resolvedBillingProfileId,
        attributes: Object.keys(attributes).length > 0 ? attributes : null,
      },
    );

    // Validation data uses the object attributes form; the insert stringifies.
    const validationData = { ...ticketData };

    // Custom validation: priority_id is required for all tickets (unified system)
    if (!validationData.priority_id) {
      throw new Error('Validation failed: priority_id is required for all tickets');
    }

    // Final validation of complete ticket data using the database schema
    // We use the database schema (which is more permissive) rather than the form schema
    const completeValidation = validateData(ticketSchema.partial(), validationData);

    // Prepare data for database insertion with stringified attributes
    const dbData = {
      ...completeValidation,
      attributes: completeValidation.attributes ? JSON.stringify(completeValidation.attributes) : null
    };

    // Human-work guard: a ticket's primary assignee must be an active internal user.
    await assertHumanWorkAssignee(trx, tenant, [dbData.assigned_to], {
      kind: 'ticket_draft',
      clientId: dbData.client_id,
      boardId: dbData.board_id,
    });

    // Insert the ticket
    await tenantDb(trx, tenant).table('tickets').insert(dbData);

    // Initialize the creator's seat responsibility before team routing can
    // advance its revision. Both bookkeeping calls may write the same work row.
    await recordSeatTicketCreated(trx, tenant, { ticket_id: ticketId, client_id: dbData.client_id, board_id: dbData.board_id }, userId);

    // Apply the routing already authorized for this transaction before publishing creation.
    if (team) {
      await team.write();
      cleanedInput.assigned_to = team.assignedTo;
    }

    // The fall-back's trace (R6/D7): one activity entry naming each configured board-owned field
    // that did not fit and the value the ticket was saved with. The same function the writers that
    // insert their own row call, so there is one opinion about what an adjustment is.
    if (boardFieldPolicy === 'fallback') {
      await recordBoardFieldFallback(trx, tenant, {
        ticketId,
        configured: configuredBoardFields,
        used: {
          priority_id: dbData.priority_id ?? null,
          category_id: dbData.category_id ?? null,
          subcategory_id: dbData.subcategory_id ?? null,
        },
        source: ticketActivitySourceForOrigin(cleanedInput.ticket_origin, cleanedInput.source),
        userId,
        occurredAt: enteredAt,
      });
    }

    if (dbData.contact_group_id) {
      await recordTicketContactGroupChange(trx, tenant, {
        ticketId,
        from: null,
        to: dbData.contact_group_id,
        source: ticketActivitySourceForOrigin(cleanedInput.ticket_origin, cleanedInput.source),
        userId,
        occurredAt: enteredAt,
      });
    }

    // Bring ticket_watchers in line with the initial attributes.watch_list (inbound To/Cc,
    // board defaults); the mirror is then rewritten from the table.
    // Skipped when the ticket was created without one (the common case).
    if (parseTicketWatchListAttributes(completeValidation.attributes).length > 0) {
      await TicketWatcherService.seedFromAttributes(trx, tenant, ticketId);
    }

    if (options?.serviceRequestSubmissionId) {
      const updated = await tenantDb(trx, tenant).table('service_request_submissions')
        .where({ submission_id: options.serviceRequestSubmissionId })
        .update({ created_ticket_id: ticketId });
      if (!updated) throw new Error('Service request submission not found');
    }

    // Auto-apply predicates against the inserted ticket in this transaction.
    // Application is idempotent; validation failures are logged without a fallback.
    try {
      await applyMatchingChecklistTemplates(trx, tenant, {
        ticket_id: ticketId,
      });
    } catch (error) {
      console.error('Failed to auto-apply checklist templates:', error);
    }

    // Publish event if publisher provided
    if (!isSilentTicketCreation(eventPublisher)) {
      const createdPublisher = isTicketCreationWithPayloadExtras(eventPublisher)
        ? eventPublisher.publisher
        : eventPublisher;
      const payloadExtras = isTicketCreationWithPayloadExtras(eventPublisher) ? eventPublisher.payloadExtras : {};
      const creationActor = isTicketCreationWithPayloadExtras(eventPublisher) ? eventPublisher.actor : undefined;
      try {
        // Tickets from inbound email or the portal often have no contact or
        // client. Carry real names plus the sender email so a workflow title
        // like "New ticket from ..." never has to fall back to an id or "".
        const requester = await loadTicketRequesterIdentity(trx, tenant, cleanedInput);
        const requesterName = resolveTicketRequesterLabel(requester);
        await createdPublisher.publishTicketCreated({
          tenantId: tenant,
          ticketId: ticketId,
          userId: userId,
          // Only a contact/system actor is passed explicitly; otherwise the publisher derives it from userId.
          ...(creationActor && !userId ? { actor: creationActor } : {}),
          metadata: {
            source: cleanedInput.source,
            board_id: cleanedInput.board_id,
            priority_id: cleanedInput.priority_id,
            client_id: cleanedInput.client_id,
            dueDate: cleanedInput.due_date ? new Date(cleanedInput.due_date).toISOString() : null,
            ticketOrigin: cleanedInput.ticket_origin || TICKET_ORIGINS.INTERNAL,
            ...(requester.clientName ? { clientName: requester.clientName } : {}),
            ...(requester.contactName ? { contactName: requester.contactName } : {}),
            ...(requester.senderEmail ? { senderEmail: requester.senderEmail } : {}),
            ...(requesterName ? { requesterName } : {}),
            ...payloadExtras
          }
        });
      } catch (error) {
        console.error('Failed to publish ticket created event:', error);
        // The transactional outbox adapter (durable inbound path) must
        // propagate so an outbox insert failure rolls back the core transaction.
        if ((createdPublisher as any).__inboundOutboxPublisher === true) {
          throw error;
        }
        // Don't throw - event publishing failure shouldn't break ticket creation
      }
    }

    // Track analytics if tracker provided
    if (analyticsTracker) {
      try {
        await analyticsTracker.trackTicketCreated({
          ticket_type: cleanedInput.source === 'email' ? 'from_email' : 'manual',
          priority_id: cleanedInput.priority_id,
          has_description: !!cleanedInput.description,
          has_category: !!cleanedInput.category_id,
          has_subcategory: !!cleanedInput.subcategory_id,
          is_assigned: !!cleanedInput.assigned_to,
          board_id: cleanedInput.board_id,
          created_via: cleanedInput.source || 'unknown',
          has_asset: false
        }, userId);

        await analyticsTracker.trackFeatureUsage('ticket_creation', userId, {
          ticket_source: cleanedInput.source || 'manual',
          used_template: false,
          automation_triggered: !!cleanedInput.email_metadata
        });
      } catch (error) {
        console.error('Failed to track ticket creation analytics:', error);
        // Don't throw - analytics failure shouldn't break ticket creation
      }
    }

    return {
      ticket_id: ticketId,
      ticket_number: ticketNumber,
      title: cleanedInput.title,
      client_id: cleanedInput.client_id,
      contact_id: cleanedInput.contact_id,
      status_id: cleanedInput.status_id,
      priority_id: cleanedInput.priority_id,
      board_id: cleanedInput.board_id,
      url: cleanedInput.url ?? null,
      severity_id: cleanedInput.severity_id ?? null,
      urgency_id: cleanedInput.urgency_id ?? null,
      impact_id: cleanedInput.impact_id ?? null,
      entered_at: cleanedInput.historical ? historicalTimestamp(cleanedInput.historical.entered_at)! : enteredAt.toISOString(),
      tenant
    };
  }

  /**
   * Create a ticket from asset with full validation
   */
  static async createTicketFromAsset(
    input: CreateTicketFromAssetInput,
    enteredBy: string,
    tenant: string,
    trx: Knex.Transaction,
    eventPublisher: TicketCreationEvents,
    analyticsTracker?: IAnalyticsTracker,
    options?: Pick<CreateTicketOptions, 'authorizeCandidate'>,
  ): Promise<CreateTicketOutput> {
    // Validate input data
    const validation = this.validateCreateTicketFromAssetData(input);
    if (!validation.valid) {
      throw new Error(`Asset ticket validation failed: ${validation.errors?.join('; ')}`);
    }

    const validatedData = validation.data;

    // FR-F2: a ticket raised from an asset inherits the asset's billing profile
    // — or its location's default — unless the caller picked one explicitly.
    const billingProfileId = validatedData.billing_profile_id
      ?? await resolveAssetBillingProfileId(trx, tenant, validatedData.asset_id);

    let contactId = validatedData.contact_name_id ?? null;
    if (!contactId) {
      const contacts = await resolveAssetTicketContactOptions(trx, tenant, validatedData.asset_id);
      if (contacts.length === 1) contactId = contacts[0].contact_name_id;
    }

    // Convert to CreateTicketInput format using the provided status_id and board_id
    const createTicketInput: CreateTicketInput = {
      title: validatedData.title,
      description: validatedData.description,
      priority_id: validatedData.priority_id,
      client_id: validatedData.client_id,
      status_id: validatedData.status_id,
      board_id: validatedData.board_id,
      contact_id: contactId,
      contact_group_id: validatedData.contact_group_id,
      billing_profile_id: billingProfileId,
      entered_by: enteredBy,
      attributes: {
        created_from_asset: validatedData.asset_id
      }
    };

    const created = await this.createTicket(
      createTicketInput, tenant, trx, {}, eventPublisher, analyticsTracker, enteredBy, options,
    );

    // Track asset-specific analytics only after model authorization has succeeded.
    if (analyticsTracker) {
      try {
        await analyticsTracker.trackTicketCreated({
          ticket_type: 'from_asset',
          priority_id: validatedData.priority_id,
          has_description: !!validatedData.description,
          has_category: false,
          has_subcategory: false,
          is_assigned: false,
          created_via: 'asset_page',
          has_asset: true
        }, enteredBy);
      } catch (error) {
        console.error('Failed to track asset ticket analytics:', error);
      }
    }

    return created;
  }

  /**
   * Update ticket with validation and business rule checking
   */
  static async updateTicket(
    ticketId: string,
    input: UpdateTicketInput,
    tenant: string,
    trx: Knex.Transaction,
    /** Who is making the change and where it came from; the model writes the timeline entry itself. */
    activity: TicketActivityContext,
    validationOptions: ValidationOptions = {},
    eventPublisher?: IEventPublisher,
    analyticsTracker?: IAnalyticsTracker,
    userId?: string,
    lockedTicket?: ITicket,
  ): Promise<any> {
    // Validate required parameters
    if (!ticketId) {
      throw new Error('Ticket ID is required');
    }
    if (!tenant) {
      throw new Error('Tenant is required');
    }
    if (!activity?.actor || !activity.source) {
      throw new Error('An activity context (actor and source) is required to update a ticket');
    }

    // Validate input data
    const validation = this.validateUpdateTicketData(input);
    if (!validation.valid) {
      throw new Error(`Update validation failed: ${validation.errors?.join('; ')}`);
    }

    const validatedData = validation.data;

    // Serialize the assignment snapshot with its mutation, including team drops.
    const db = tenantDb(trx, tenant);

    const currentTicket = lockedTicket ?? await db.table('tickets')
      .where({ ticket_id: ticketId })
      .forUpdate()
      .first();

    if (!currentTicket) {
      throw new Error('Ticket not found');
    }

    // Clean up the data before update
    const teamWasSupplied = validatedData.assigned_team_id !== undefined;
    const nextTeamId = validatedData.assigned_team_id ?? null;
    await assertImplicitTeamAssignmentUnlocked(trx, tenant, currentTicket, nextTeamId);
    const updateData = cleanNullableFields({ ...validatedData });
    delete updateData.assigned_team_id;
    const effectiveBoardId = updateData.board_id || currentTicket.board_id;
    const isBoardChange =
      'board_id' in updateData &&
      !!updateData.board_id &&
      updateData.board_id !== currentTicket.board_id;

    if (isBoardChange && !updateData.status_id) {
      throw new Error('Changing the board requires selecting a status for the destination board');
    }

    if (updateData.status_id) {
      const statusResult = effectiveBoardId
        ? await this.validateStatusBelongsToBoard(
          updateData.status_id,
          effectiveBoardId,
          tenant,
          trx
        )
        : {
          valid: false,
          error: 'Invalid status: board_id is required when selecting a ticket status'
        };

      if (!statusResult.valid && statusResult.error) {
        throw new Error(statusResult.error);
      }
    }

    // Validate location belongs to the client if provided
    if (!validationOptions.skipLocationValidation && 'location_id' in updateData && updateData.location_id) {
      const clientId = 'client_id' in updateData ? updateData.client_id : currentTicket.client_id;
      const locationResult = await this.validateLocationBelongsToClient(
        updateData.location_id,
        clientId,
        tenant,
        trx
      );
      if (!locationResult.valid && locationResult.error) {
        throw new Error(locationResult.error);
      }
    }

    // R2/R4/R5/R6 for an update, applied in the model so the paths with no funnel of their own —
    // workflow `tickets.update_fields` and the inbound webhook update — are covered too. Only what
    // the patch touches is checked, so an unrelated edit still saves on a ticket whose stored
    // values already break a rule (D3).
    const patchProblems = await prepareTicketFieldPatch(
      trx,
      tenant,
      currentTicket,
      updateData,
      validationOptions.boardFieldPolicy ?? 'refuse'
    );
    const [patchProblem] = patchProblems;
    if (patchProblem) throw new BoardFieldRuleError(patchProblem);
    await prepareTicketContactGroupPatch(trx, tenant, currentTicket, updateData);

    // A write that changes nothing writes neither a stamp nor an entry (same rule as applyTicketPatch).
    // Validation above has already run, so a refused no-op patch is still refused. An explicitly
    // supplied team that equals the stored one is not a change.
    const teamChanges = teamWasSupplied && nextTeamId !== (currentTicket.assigned_team_id ?? null);
    const changedColumns = changedPatchColumns(currentTicket, updateData);
    if (changedColumns.length === 0 && !teamChanges) {
      return currentTicket;
    }
    if (!teamChanges && !hasCuratedChanges(buildCuratedTicketDiff(currentTicket, updateData))) {
      // Bookkeeping only: write the columns, leave Last Updated alone (no entry would explain it).
      console.warn('[ticketActivity] updateTicket changed only non-curated columns; written without a stamp', {
        tenant,
        ticketId,
        columns: changedColumns,
      });
      const { updated_at: _skipAt, updated_by: _skipBy, ...bookkeeping } = updateData as Record<string, any>;
      const [bookkept] = await db.table('tickets')
        .where({ ticket_id: ticketId })
        .update({ ...bookkeeping, ...ticketStatusClockPatch(trx, updateData.status_id) })
        .returning('*');
      if (!bookkept) {
        throw new Error('Ticket not found or update failed');
      }
      return bookkept;
    }

    // Human-work guard: validate assigned_to only when this write changes it, so legacy
    // references (e.g. a former agent user) never block unrelated edits.
    const pendingPlacement = { clientId: updateData.client_id, boardId: updateData.board_id };
    const reassigning = 'assigned_to' in updateData && updateData.assigned_to !== undefined
      && updateData.assigned_to !== currentTicket.assigned_to;
    if (reassigning && updateData.assigned_to) {
      await assertHumanWorkAssignee(trx, tenant, [updateData.assigned_to], { kind: 'ticket', ticketId, pending: pendingPlacement });
    }
    // A move that takes the ticket out of a seat arrangement is not refused: releaseSeatTicketOnMove,
    // after the write, clears and drops the seat technicians it strands (F094).

    let finalizeResourceReassignment = reassigning
      ? await prepareTicketResourceReassignment(trx, tenant, ticketId, currentTicket.assigned_to, updateData.assigned_to)
      : null;

    // Update the ticket
    const [updatedTicket] = await db.table('tickets')
      .where({ ticket_id: ticketId })
      .update({
        ...updateData,
        ...ticketStatusClockPatch(trx, updateData.status_id),
        ...ticketUpdateStamp(trx, input.updated_by ?? userId ?? null)
      })
      .returning('*');

    if (!updatedTicket) {
      throw new Error('Ticket not found or update failed');
    }

    // A null intermediate principal may still resolve an explicitly supplied team.
    // Keep detached resources until then; explicit principals finalize before seat cleanup.
    if (finalizeResourceReassignment && (updatedTicket.assigned_to || !teamWasSupplied)) {
      await finalizeResourceReassignment(updatedTicket.assigned_to);
      finalizeResourceReassignment = null;
    }

    if ('assigned_to' in updateData && (updateData.assigned_to ?? null) !== (currentTicket.assigned_to ?? null)) {
      // LEVERAGE: pattern ticket-assignee-write — every tickets.assigned_to change advances the seat work revision in its transaction
      await recordTicketAssigneeChange(trx, tenant, ticketId);
    }

    // LEVERAGE: pattern ticket-placement-write — every tickets.client_id / tickets.board_id change settles the seat work state in its transaction
    const placementRelease = finalizeResourceReassignment ? { assigneeCleared: false } : await releaseSeatTicketOnMove(trx, tenant, ticketId, currentTicket, updatedTicket);
    if (placementRelease.assigneeCleared) {
      updatedTicket.assigned_to = null;
    }

    // Clearing a principal drops its team unless this patch explicitly supplies one.
    const teamDropped = await dropTicketTeamOnUnassignment(trx, tenant, input.updated_by ?? userId ?? null, ticketId, currentTicket.assigned_to, updatedTicket.assigned_to, teamWasSupplied, undefined, false);
    if (teamWasSupplied) {
      await applyTicketTeamColumnChange(trx, tenant, input.updated_by ?? userId ?? null, ticketId, {
        currentTeamId: currentTicket.assigned_team_id ?? null,
        nextTeamId,
      });
    }
    if (teamWasSupplied || teamDropped || placementRelease.assigneeCleared) {
      Object.assign(updatedTicket, await db.table('tickets').where({ ticket_id: ticketId }).first());
      updateData.assigned_team_id = updatedTicket.assigned_team_id;
      updateData.assigned_to = updatedTicket.assigned_to;
    }
    if (finalizeResourceReassignment) {
      await finalizeResourceReassignment(updatedTicket.assigned_to);
      // Settle placement after explicit team resolution and resource finalization. If this release
      // clears the assignee, the one entry below must say so: refresh the final assignment.
      const lateRelease = await releaseSeatTicketOnMove(trx, tenant, ticketId, currentTicket, updatedTicket);
      if (lateRelease.assigneeCleared) {
        Object.assign(updatedTicket, await db.table('tickets').where({ ticket_id: ticketId }).first());
        updateData.assigned_team_id = updatedTicket.assigned_team_id;
        updateData.assigned_to = updatedTicket.assigned_to;
      }
    }

    // One timeline
    // Contact group: CURATED_TICKET_FIELDS includes contact_group_id, so this entry carries it. Do not
    // also call recordTicketContactGroupChange here (it would leave a second entry).
    // One timeline entry for the write, in the same transaction (rolls back with it). `updateData`
    // now carries the final assignment after team drops and seat releases.
    await recordTicketUpdateActivity(trx, {
      tenant,
      ticketId,
      before: currentTicket,
      patch: updateData,
      actor: activity.actor,
      source: activity.source,
      // Default to the stamp's own time so `updated_at` and the entry agree.
      occurredAt: activity.occurredAt ?? updatedTicket.updated_at,
      details: activity.details,
    });

    const finalChanges = Object.fromEntries(Object.keys(updateData).map((key) => [key, updatedTicket[key]]));

    // Publish update event if publisher provided
    if (eventPublisher) {
      try {
        await eventPublisher.publishTicketUpdated({
          tenantId: tenant,
          ticketId: ticketId,
          userId: userId,
          changes: buildTicketModelChanges(currentTicket, finalChanges),
          metadata: {
            updated_fields: Object.keys(updateData)
          }
        });
      } catch (error) {
        console.error('Failed to publish ticket updated event:', error);
        if (eventPublisher && (eventPublisher as any).__inboundOutboxPublisher === true) {
          throw error;
        }
      }
    }

    // Track analytics if tracker provided
    if (analyticsTracker) {
      try {
        await analyticsTracker.trackTicketUpdated({
          ticket_id: ticketId,
          changes: Object.keys(updateData),
          updated_via: 'manual',
          metadata: {
            is_assignment_change: 'assigned_to' in updateData,
            is_status_change: 'status_id' in updateData,
            is_priority_change: 'priority_id' in updateData
          }
        }, userId);
      } catch (error) {
        console.error('Failed to track ticket update analytics:', error);
      }
    }

    return updatedTicket;
  }

  /**
   * Validates comment creation input
   */
  static validateCreateCommentInput(input: CreateCommentValidationInput): TicketValidationResult {
    try {
      const validatedData = validateData(createCommentSchema, input);
      return { valid: true, data: validatedData };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Comment validation failed']
      };
    }
  }

  /**
   * Create a comment for a ticket with validation
   */
  static async createComment(
    input: CreateCommentInput,
    tenant: string,
    trx: Knex.Transaction,
    eventPublisher?: IEventPublisher,
    analyticsTracker?: IAnalyticsTracker,
    userId?: string
  ): Promise<CreateCommentOutput> {
    // Validate required tenant
    if (!tenant) {
      throw new Error('Tenant is required');
    }

    // Validate input data
    const validation = this.validateCreateCommentInput(input);
    if (!validation.valid) {
      throw new Error(`Comment validation failed: ${validation.errors?.join('; ')}`);
    }

    const validatedData = validation.data;
    const db = tenantDb(trx, tenant);

    // Verify ticket exists and belongs to tenant
    const ticketQuery = db.table('tickets');
    // Read text for historical bounds: the PG Date parser discards microseconds.
    if (input.historical) ticketQuery.select('*', trx.raw('entered_at::text as entered_at'));
    const ticket = await ticketQuery
      .where({
        ticket_id: validatedData.ticket_id
      })
      .first();

    if (!ticket) {
      throw new Error('Ticket not found or does not belong to tenant');
    }

    if (validatedData.contact_id) {
      const contact = await db.table('contacts')
        .where({
          contact_name_id: validatedData.contact_id,
        })
        .first();

      if (!contact) {
        throw new Error('Contact not found or does not belong to tenant');
      }
    }

    const commentId = uuidv4();
    let parentCommentId = validatedData.parent_comment_id || null;
    let threadId = uuidv4();
    let commentIsInternal = validatedData.is_internal || false;
    // Set only for a labelled (co-managed) thread; stays undefined for every native comment.
    let labelledAudience: string | undefined;
    const now = new Date();
    // An imported comment is stored with the stamp it had in the source
    // system. The ticket bound is checked here; the parent bound is checked
    // once the parent row is loaded below.
    const historical = input.historical;
    // Imported either way: an importer that could not carry a date (or whose
    // source has none) still gets the import's silence, not a live reply's
    // side effects.
    const imported = input.imported === true || Boolean(historical);
    if (historical) {
      const violation = historicalCommentViolation(historical.created_at, {
        ticketEnteredAt: ticket.entered_at,
        now,
      });
      if (violation) {
        throw historicalCommentError(violation);
      }
    }
    const stamp = historical ? historicalTimestamp(historical.created_at)! : now.toISOString();

    // Map legacy/alias author types to current enum: internal | client | unknown
    // Map to DB enum/text values that align with comment_author_type_new
    const dbAuthorType = (() => {
      switch (validatedData.author_type) {
        case 'internal':
        case 'system':
          return 'internal';
        case 'contact':
          return 'client';
        default:
          return 'unknown';
      }
    })();

    if (parentCommentId) {
      const parentQuery = db.table('comments as parent')
        .where('parent.comment_id', parentCommentId);
      db.tenantJoin(parentQuery, 'comment_threads as thread', 'parent.thread_id', 'thread.thread_id');
      const parent = (await parentQuery
        .select({
          comment_id: 'parent.comment_id',
          ticket_id: 'parent.ticket_id',
          thread_id: 'parent.thread_id',
          deleted_at: 'parent.deleted_at',
          parent_created_at: historical ? trx.raw('parent.created_at::text') : 'parent.created_at',
          thread_is_internal: 'thread.is_internal',
          thread_audience: 'thread.collaboration_audience',
          thread_conversation_id: 'thread.conversation_id',
        })
        .first()) as unknown as
        | {
            ticket_id: string;
            deleted_at?: Date | string | null;
            parent_created_at?: Date | string | null;
            thread_id: string;
            thread_is_internal?: boolean | null;
            thread_audience?: string | null;
            thread_conversation_id?: string | null;
          }
        | undefined;

      // A named conversation's thread is refused as if the parent did not exist. This must stay
      // ahead of the client re-root below, which would otherwise publish the reply.
      if (!parent || parent.thread_conversation_id) {
        throw new Error('Parent comment not found');
      }

      if (parent.ticket_id !== validatedData.ticket_id) {
        throw new Error('Parent comment must belong to the same ticket');
      }

      if (parent.deleted_at) {
        throw new Error('Cannot reply to a deleted comment');
      }

      if (historical) {
        const violation = historicalCommentViolation(historical.created_at, {
          parentCreatedAt: parent.parent_created_at,
          now,
        });
        if (violation) {
          throw historicalCommentError(violation);
        }
      }

      // D1 (alga-2026-0002798): a client/contact author can never create an
      // internal comment. If the parent thread is internal, do not join it (a
      // public comment inside an internal thread would be hidden/misrouted);
      // store a top-level public comment in a fresh public thread instead.
      // LEVERAGE: pattern non-internal-author-visibility-guard — duplicated in packages/tickets/src/models/comment.ts (insert); extract a shared visibility resolver.
      if (Boolean(parent.thread_is_internal) && dbAuthorType === 'client') {
        parentCommentId = null;
        commentIsInternal = false;
      } else {
        threadId = parent.thread_id;
        commentIsInternal = Boolean(parent.thread_is_internal);
        // A reply inherits its thread's audience. Only a labelled (co-managed) thread
        // is re-read under lock, so legacy threads cost no extra statement.
        labelledAudience = await nativeReplyAudience(trx, tenant,
          { thread_id: parent.thread_id, collaboration_audience: parent.thread_audience, is_internal: parent.thread_is_internal },
          { isInternal: validatedData.is_internal, audience: validatedData.collaboration_audience,
            author: input.audience_author, ticketId: validatedData.ticket_id }) ?? undefined;
      }
    }

    // Audience of a NEW thread: {} (no SQL) for internal notes, plain authors and PSA tenants;
    // fails closed in a co-managed workspace when a staff comment names no audience.
    // LEVERAGE: pattern thread-audience-insert — nativeThreadAudience + spread into the comment_threads insert + label the publication payload is repeated at 5 sites (ticketModel, Comment.insert, optimizedTicketActions, ticketActions, TicketService); a single 'insertCommentThread' write path below would own it
    const threadAudience = parentCommentId ? {} : await nativeThreadAudience(trx, tenant, {
      isInternal: commentIsInternal,
      authorType: dbAuthorType,
      audience: validatedData.collaboration_audience,
      author: input.audience_author,
      ticketId: validatedData.ticket_id,
    });
    labelledAudience ??= threadAudience.collaboration_audience;

    // One-off Cc/Bcc ride along in metadata. Visibility is resolved above, so a
    // reply inheriting an internal thread is rejected here too.
    const emailRecipients = await prepareCommentEmailRecipients(trx, tenant, {
      cc: validatedData.emailRecipients?.cc,
      bcc: validatedData.emailRecipients?.bcc,
      isInternal: commentIsInternal,
    });
    const commentMetadata = emailRecipients
      ? { ...(validatedData.metadata ?? {}), email_recipients: emailRecipients }
      : validatedData.metadata;

    // A source author with no Alga identity keeps their name through the
    // owner-local collaboration reference; the CHECK requires author_type
    // 'internal' with no user_id and no contact_id, so a caller that names
    // either one is refused here rather than at the constraint.
    const attribution = input.retained_attribution;
    if (attribution && (dbAuthorType !== 'internal' || validatedData.author_id || validatedData.contact_id)) {
      throw new Error(
        'TicketModel.createComment: retained_attribution requires author_type "internal" with no author_id and no contact_id'
      );
    }

    const baseCommentData: any = {
      comment_id: commentId,
      tenant,
      ticket_id: validatedData.ticket_id,
      note: validatedData.content,
      is_internal: commentIsInternal,
      is_resolution: validatedData.is_resolution || false,
      is_system_generated: validatedData.is_system_generated ?? false,
      author_type: dbAuthorType as any,
      user_id: validatedData.author_id || null,
      contact_id: validatedData.contact_id || null,
      metadata: commentMetadata ? JSON.stringify(commentMetadata) : null,
      thread_id: threadId,
      parent_comment_id: parentCommentId,
      created_at: stamp,
      updated_at: stamp,
      ...(attribution ?? {}),
    };

    if (!parentCommentId) {
      await db.table('comment_threads').insert({
        tenant,
        thread_id: threadId,
        ticket_id: validatedData.ticket_id,
        project_task_id: null,
        root_comment_id: commentId,
        is_internal: commentIsInternal,
        ...threadAudience,
        reply_count: 0,
        last_activity_at: stamp,
        created_at: stamp,
        created_by: validatedData.author_id || null,
      });
    }

    await db.table('comments').insert(baseCommentData);
    await reconcileCommentAttachments(trx, tenant, commentId, userId || validatedData.author_id || '');

    if (parentCommentId) {
      await db.table('comment_threads')
        .where({ thread_id: threadId })
        .update({
          reply_count: trx.raw('reply_count + 1'),
          // A historical reply must not move a newer thread's activity backwards.
          last_activity_at: historical
            ? trx.raw('GREATEST(last_activity_at, ?::timestamptz)', [stamp])
            : stamp,
        });
    }

    // Reopen a closed bundle master before evaluating response-state rules so
    // a freshly reopened sync_updates master transitions cleanly to awaiting_internal.
    // Opt-in only (inbound email replies) and guarded on ticket.master_ticket_id
    // already loaded above so workflow/system comments never reopen a closed master
    // and non-bundled tickets incur zero additional SQL statements on the hot path.
    if (
      input.reopenBundleMasterOnChildReply === true &&
      !commentIsInternal &&
      !imported &&
      !validatedData.metadata?.opensTicket &&
      ticket.master_ticket_id
    ) {
      await maybeReopenBundleMasterFromChildReply(
        trx,
        tenant,
        validatedData.ticket_id,
        validatedData.author_id ?? userId ?? null,
        undefined,
        input.bundleMasterReopenGate
      );
    }

    // An imported comment is not a live client reply: it never changes the
    // response state, so it can never start or satisfy an SLA clock.
    if (validatedData.author_type === 'contact' && !imported) {
      await applyCommentResponseState(trx, {
        tenant,
        ticketId: validatedData.ticket_id,
        authorType: 'client',
        isInternal: commentIsInternal,
        userId: validatedData.author_id ?? userId ?? null,
        announce: announcerFor(eventPublisher),
      });
    }

    // Publish comment event if publisher provided
    if (eventPublisher) {
      try {
        // Resolve a display name so notification templates render the author/body.
        // Inbound-email comments frequently match no contact and no user; the
        // shared resolver falls back to the stored sender identity, never to a
        // placeholder, and never leaves the schema-required field empty.
        const authorName = await resolveCommentAuthorDisplay(trx, tenant, {
          contact_id: validatedData.contact_id,
          user_id: validatedData.author_id,
          metadata: validatedData.metadata,
        });
        // Never substitute a non-user id: a user-less comment is published as a CONTACT
        // (matched sender) or SYSTEM actor with no payload.userId.
        const actor = resolveTicketEventActor({
          userId: userId || validatedData.author_id,
          contactId: validatedData.contact_id,
        });

        const event = {
          tenantId: tenant,
          ticketId: validatedData.ticket_id,
          commentId: commentId,
          userId: userId || validatedData.author_id || undefined,
          actor,
          metadata: {
            author_type: dbAuthorType,
            is_internal: validatedData.is_internal,
            isInternal: commentIsInternal,
            is_resolution: validatedData.is_resolution,
            content: validatedData.content,
            author: authorName,
            // Present only on labelled threads, so a native event is byte-identical.
            ...(labelledAudience ? { collaborationAudience: labelledAudience, threadId } : {})
          }
        };
        await publishCommentEvent(trx, 'ticket', {
          tenantId: tenant,
          ticketId: validatedData.ticket_id,
          commentId,
          userId: event.userId,
          actor: event.actor,
          metadata: event.metadata,
          eventType: 'TICKET_COMMENT_ADDED',
        }, async () => {
          if ((eventPublisher as any).__inboundOutboxPublisher === true) {
            // The inbound publisher writes its durable outbox in this transaction.
            await eventPublisher.publishCommentCreated(event);
          } else {
            await persistCommentPublication(trx, { eventType: 'TICKET_COMMENT_ADDED', payload: buildTicketCommentAddedPayload({
              tenantId: tenant, occurredAt: new Date().toISOString(), ticketId: validatedData.ticket_id, commentId, actor,
              comment: { content: validatedData.content, author: authorName,
                isInternal: commentIsInternal, authorType: dbAuthorType },
              ...(labelledAudience ? { collaboration_audience: labelledAudience as NativeCommentAudience, thread_id: threadId } : {}),
            }) });
          }
        });
      } catch (error) {
        console.error('Failed to publish comment created event:', error);
        throw error;
      }
    }

    // Track analytics if tracker provided
    if (analyticsTracker) {
      try {
        await analyticsTracker.trackCommentCreated({
          ticket_id: validatedData.ticket_id,
          is_internal: commentIsInternal,
          is_resolution: validatedData.is_resolution || false,
          author_type: dbAuthorType,
          created_via: 'manual'
        }, userId);
      } catch (error) {
        console.error('Failed to track comment creation analytics:', error);
      }
    }

    return {
      comment_id: commentId,
      ticket_id: validatedData.ticket_id,
      content: validatedData.content,
      author_type: validatedData.author_type || 'system',
      is_internal: commentIsInternal,
      created_at: stamp
    };
  }

  /**
   * Get default status ID for tickets
   * Falls back to the first available ticket status if no default is explicitly set
   */
  static async getDefaultStatusId(
    tenant: string,
    trx: Knex.Transaction,
    boardId?: string | null
  ): Promise<string | null> {
    if (!boardId) {
      return null;
    }

    // First try to find an explicitly marked default status
    const db = tenantDb(trx, tenant);

    const defaultStatus = await db.table('statuses')
      .where({
        is_default: true,
        status_type: 'ticket',
        board_id: boardId
      })
      .first();

    if (defaultStatus?.status_id) {
      return defaultStatus.status_id;
    }

    // Fall back to the first ticket status ordered by order_number
    const firstStatus = await db.table('statuses')
      .where({
        status_type: 'ticket',
        board_id: boardId
      })
      .orderBy('order_number', 'asc')
      .first();

    return firstStatus?.status_id || null;
  }

  /**
   * Find status by name and type
   */
  static async findStatusByName(
    statusName: string,
    itemType: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<string | null> {
    const status = await tenantDb(trx, tenant).table('statuses')
      .where({
        name: statusName,
        item_type: itemType
      })
      .first();

    return status?.status_id || null;
  }

  /**
   * Find priority by name
   */
  static async findPriorityByName(
    priorityName: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<string | null> {
    const priority = await tenantDb(trx, tenant).table('priorities')
      .where({
        priority_name: priorityName
      })
      .first();

    return priority?.priority_id || null;
  }
}
