// server/src/interfaces/ticket.interfaces.tsx
import { TenantEntity } from ".";
import type { PredicateGroup } from '@alga-psa/predicates';
import { ITaggable, type IDisplayTag } from './tag.interfaces';
import { IClientLocation } from "./client.interfaces";
import { IComment } from './comment.interface';
import { IDocument } from './document.interface';
import type { IExternalEntityLink, PortalTicketExternalLink } from './externalSystem.interfaces';

/**
 * Response state tracking for tickets.
 * Tracks who needs to respond next on a ticket:
 * - 'awaiting_client': Support has responded, waiting for client
 * - 'awaiting_internal': Client has responded, waiting for support
 * - null: No response state tracking needed
 */
export type TicketResponseState = 'awaiting_client' | 'awaiting_internal' | null;

export const TICKET_ORIGINS = {
  INTERNAL: 'internal',
  CLIENT_PORTAL: 'client_portal',
  INBOUND_EMAIL: 'inbound_email',
  API: 'api',
  RECURRING: 'recurring',
} as const;

export type TicketOrigin =
  (typeof TICKET_ORIGINS)[keyof typeof TICKET_ORIGINS];
/** What the origin badge can show. `import` and `other` come from a ticket's origin link, never from the stored column. */
export type TicketOriginDisplay = TicketOrigin | 'import' | 'other';

export interface ITicket extends TenantEntity, ITaggable {
  ticket_id?: string;
  master_ticket_id?: string | null;
  ticket_number: string;
  title: string;
  url: string | null;
  // Nullable classification references (server/API create only; distinct from
  // the numeric itil_impact/itil_urgency fields below).
  severity_id?: string | null;
  urgency_id?: string | null;
  impact_id?: string | null;
  board_id: string;
  client_id: string | null;
  location_id?: string | null;
  /**
   * Billing profile this ticket's work is attributed to — a soft default, never
   * required. Unset means charge attribution falls through to the contract or
   * the client's default profile.
   */
  billing_profile_id?: string | null;
  contact_name_id: string | null;
  /** A contact group of the ticket's client the ticket is shared with, next to its requester. */
  contact_group_id?: string | null;
  /** Display-only: name of that group, joined on read. */
  contact_group_name?: string | null;
  status_id: string;
  category_id: string | null;
  subcategory_id: string | null;
  entered_by: string;
  updated_by: string | null;
  closed_by: string | null;
  assigned_to: string | null;
  /** Display name of the assignee, when supplied with the ticket (for example an
   * assignee disclosed by name only, or one no longer offered for assignment). */
  assigned_to_name?: string | null;
  assigned_team_id?: string | null;
  entered_at: string | null; // Changed from Date to string
  /** When the ticket entered its current status (maintained on every status change). */
  status_changed_at?: string | null;
  updated_at: string | null; // Changed from Date to string
  closed_at: string | null;  // Changed from Date to string
  /** Denormalized close flag kept in sync with the selected status. */
  is_closed?: boolean;
  due_date?: string | null;         // Optional due date for the ticket
  /** Source ticket this one was duplicated from (create-only provenance, no FK). */
  duplicated_from_ticket_id?: string | null;
  /** Display-only: number of the source ticket, joined on read. */
  duplicated_from_ticket_number?: string | null;
  /** Ticket template this one was created from (create-only provenance, no FK). */
  created_from_template_id?: string | null;
  /** Display-only: name of the source template, joined on read. */
  created_from_template_name?: string | null;
  attributes: Record<string, unknown> | null; // Changed from any to unknown
  priority_id?: string | null; // Used for both custom and ITIL priorities (unified system)
  estimated_hours?: number;
  location?: IClientLocation; // For populated location data
  // ITIL-specific fields (for priority calculation)
  itil_impact?: number; // 1-5 scale (1 = High, 5 = Low) - used for ITIL priority calculation
  itil_urgency?: number; // 1-5 scale (1 = High, 5 = Low) - used for ITIL priority calculation
  itil_priority_level?: number; // 1-5 calculated ITIL priority based on impact × urgency matrix
  // Response state tracking (who needs to respond next)
  response_state?: TicketResponseState;
  // Derived ticket creation origin signal for UI display.
  ticket_origin?: TicketOriginDisplay;
  // SLA tracking fields
  sla_policy_id?: string | null;           // The SLA policy applied to this ticket
  sla_started_at?: string | null;          // When the SLA clock started
  sla_response_due_at?: string | null;     // When first response is due
  sla_response_at?: string | null;         // When first response was made
  sla_response_met?: boolean | null;       // Whether response SLA was met
  sla_resolution_due_at?: string | null;   // When resolution is due
  sla_resolution_at?: string | null;       // When ticket was resolved
  sla_resolution_met?: boolean | null;     // Whether resolution SLA was met
  sla_paused_at?: string | null;           // When SLA was paused (null = not paused)
  sla_total_pause_minutes?: number;        // Cumulative pause time in minutes
  // Structured references to records in external systems. Not shown to client contacts.
  external_links?: IExternalEntityLink[];
}

export type TicketLatestActivityActorKind = 'user' | 'client_user' | 'service' | 'contact' | 'email_sender' | 'system';

export interface ITicketLatestActivityActor {
  kind: TicketLatestActivityActorKind;
  name: string | null;
}

export interface ITicketListItem extends Omit<ITicket, 'status_id' | 'priority_id' | 'board_id' | 'entered_by' | 'category_id' | 'subcategory_id'> {
  /**
   * Who is responsible for the ticket: set only on lists whose reader is offered responsibility
   * (`seatResponsibilityOffered`), and only for a ticket of a client in a live seat arrangement.
   */
  seat_responsibility?: 'client_it' | 'msp' | null;
  /**
   * The revision a handoff of this ticket must name (`seatHandoffDirection` lists): set with `seat_responsibility`, for a
   * ticket of a client in a live seat arrangement. Zero until the ticket's first handoff.
   */
  seat_responsibility_revision?: number;
  status_id: string | null;
  priority_id: string | null;
  board_id: string | null;
  category_id: string | null;
  subcategory_id: string | null;
  entered_by: string | null;
  status_name: string;
  priority_name: string;
  priority_color?: string;
  board_name: string;
  category_name: string;
  client_name: string;
  client_logo_url?: string | null;
  contact_name: string | null;
  contact_avatar_url?: string | null;
  /** The ticket's own location, for the optional Location column (off by default). */
  ticket_location_name?: string | null;
  /** Chip tags for the requester, already filtered to the caller's audience by the display rules. */
  contact_tags?: IDisplayTag[];
  /** Chip tags for the client, already filtered to the caller's audience by the display rules. */
  client_tags?: IDisplayTag[];
  entered_by_name: string;
  assigned_to_name: string | null;
  additional_agent_count?: number;
  additional_agents?: { user_id: string; name: string }[];  // Additional agents for tooltip display with avatars
  assigned_team_name?: string | null;
  bundle_child_count?: number;
  bundle_open_child_count?: number;
  bundle_master_ticket_number?: string | null;
  bundle_distinct_client_count?: number;
  // Newest of the ticket's own timestamps and its newest published comment.
  latest_activity_at?: string | null;
  // Who produced the activity shown in latest_activity_at; null when nobody can be named.
  latest_activity_actor?: ITicketLatestActivityActor | null;
}

/**
 * Sentinel stored in `ITicketListFilters.assignedToIds` meaning "the viewing user". It is kept as-is in
 * URLs, saved views and board default views, and resolved to the viewer's id only when the filter
 * compiles to SQL (`ticketFiltersToPredicates`, from `context.userId`).
 */
export const TICKET_ASSIGNEE_ME = 'me';

/** One named view of the ticket list, with the number of rows its filter returns under the current filters. */
export interface ITicketListViewSummary {
  key: string;
  /** i18n key (features/tickets namespace) and its English default. */
  labelKey: string;
  defaultLabel: string;
  count: number;
}

export type TicketReportScope = 'client' | 'roster';

export type TicketStat = 'open' | 'unassigned' | 'slaAtRisk' | 'slaBreached' | 'awaitingCustomer';

export interface TicketStats {
  asOf: string;
  counts: Record<TicketStat, number>;
}

export interface ITicketListFilters {
  invalidReportLink?: boolean;
  reportScope?: TicketReportScope;
  reportWhere?: PredicateGroup;
  quickStat?: { key: TicketStat; asOf?: string };
  boardId?: string;                   // Legacy single-board include (deep links)
  boardIds?: string[];                // Boards to include ('no-board' sentinel matches tickets with no board)
  excludeBoardIds?: string[];         // Boards to exclude ('no-board' sentinel excludes tickets with no board)
  statusId?: string;
  priorityId?: string;
  categoryId?: string;                // Legacy single-category include (deep links)
  categoryIds?: string[];             // Categories to include (parent or subcategory ids; 'no-category' sentinel matches uncategorized)
  excludeCategoryIds?: string[];      // Categories to exclude (parent or subcategory ids; 'no-category' sentinel excludes uncategorized)
  clientId?: string;
  contactId?: string;
  searchQuery?: string;
  boardFilterState: 'active' | 'inactive' | 'all';
  showOpenOnly?: boolean;
  tags?: string[];
  assignedToIds?: string[];        // User IDs to filter by, or the TICKET_ASSIGNEE_ME ('me') sentinel for the viewing user (assigned_to only)
  assignedTeamIds?: string[];      // Array of team IDs to filter by
  includeUnassigned?: boolean;     // Include tickets with no assignee
  // NOT the assignee filter's "Me" (see TICKET_ASSIGNEE_ME in assignedToIds). This is the task-link picker's
  // "involves me" scope: caller is the assignee, an additional agent, or a member of the assigned team.
  // Bypassed (no-op) for callers holding project:read.
  assignedToMe?: boolean;
  // Due date filters
  dueDateFilter?: 'all' | 'overdue' | 'upcoming' | 'today' | 'no_due_date' | 'before' | 'after' | 'custom';
  dueDateFrom?: string;            // ISO date string for custom range start
  dueDateTo?: string;              // ISO date string for custom range end
  sortBy?: string;
  sortDirection?: 'asc' | 'desc';
  responseState?: 'awaiting_client' | 'awaiting_internal' | 'none' | 'all';
  slaStatusFilter?: 'all' | 'has_sla' | 'no_sla' | 'on_track' | 'breached' | 'paused';
  bundleView?: 'bundled' | 'individual';
  /**
   * Key of a named view the caller's list offers (see `ITicketListViewSummary`). The server resolves it against
   * the views the caller is entitled to; a key it does not offer is ignored.
   */
  listView?: string;
  /**
   * Predicate filters over the ticket query schema (packages/tickets/src/lib/ticketQuerySchema.ts):
   * one flat `and` group. New filter dimensions are expressed here, not as new keys on this interface.
   */
  where?: PredicateGroup;
}

export interface IPriority extends TenantEntity {
  priority_id: string;
  priority_name: string;
  order_number: number;
  color: string;
  item_type: 'ticket' | 'project_task';
  created_by: string;
  created_at: Date;
  updated_at?: Date;
  is_from_itil_standard?: boolean;
  itil_priority_level?: number;
}

export interface IStandardPriority {
  priority_id: string;
  priority_name: string;
  order_number: number;
  color: string;
  item_type: 'ticket' | 'project_task';
  created_at: Date;
  updated_at: Date;
  is_itil_standard?: boolean;
  itil_priority_level?: number | null;
}

export interface ITicketStatus {
  status_id: string;
  name: string;
  is_closed: boolean;
}

export interface ITicketCategory extends TenantEntity {
  category_id: string;
  category_name: string;
  parent_category?: string;
  board_id?: string;
  created_by?: string;
  created_at?: Date;
  description?: string;
  display_order?: number;
  is_from_itil_standard?: boolean; // Flag to distinguish ITIL categories from custom categories
  /** The `standard_categories.id` this row was copied from; set by ITIL seeding alone. */
  standard_category_id?: string | null;
}

export interface IAgentSchedule {
  userId: string;
  minutes: number;
}

export interface ITicketWithDetails extends ITicket {
  portalExternalLinks?: PortalTicketExternalLink[];
  status_name?: string;
  priority_name?: string;
  priority_color?: string;
  conversations?: IComment[];
  documents?: IDocument[];
  userMap?: Record<string, {
    first_name: string;
    last_name: string;
    user_id: string;
    email?: string;
    user_type: string;
    avatarUrl: string | null;
  }>;
  contactMap?: Record<string, {
    contact_id: string;
    full_name: string;
    email?: string;
    avatarUrl: string | null;
  }>;
}
