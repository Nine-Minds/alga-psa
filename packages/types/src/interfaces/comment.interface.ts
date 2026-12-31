import { TenantEntity } from './index';
import type { IExternalEntityLink } from './externalSystem.interfaces';

export type CommentAuthorType = 'internal' | 'client' | 'contact' | 'system' | 'unknown' | 'ai';
export const COMMENT_RESPONSE_SOURCES = {
  CLIENT_PORTAL: 'client_portal',
  INBOUND_EMAIL: 'inbound_email',
} as const;

/**
 * Canonical comment authorship linkage.
 *
 * - Internal/system comments generally have `user_id` and no `contact_id`.
 * - Contact-only comments have `contact_id` and no `user_id`.
 * - Client-user comments can carry both IDs, preserving user identity while
 *   retaining contact linkage for display/notification fallbacks.
 * - AI comments carry neither user nor contact identity.
 */
export type CommentAuthorship =
  | { author_type: Exclude<CommentAuthorType, 'ai'>; user_id?: string | null; contact_id?: string | null }
  | { author_type: 'ai'; user_id?: null; contact_id?: null };

export type CommentResponseSource =
  (typeof COMMENT_RESPONSE_SOURCES)[keyof typeof COMMENT_RESPONSE_SOURCES];
export type InboundEmailProviderType = 'google' | 'microsoft' | 'imap';

export interface CommentMetadataEmail {
  provider?: InboundEmailProviderType;
  [key: string]: unknown;
}

/**
 * One-off Cc/Bcc recipient explicitly added to a single public comment. These
 * are never promoted to the ticket watch list: they receive that one comment
 * email and nothing after it.
 */
export interface CommentEmailRecipient {
  email: string;
  name?: string;
  contact_id?: string;
  user_id?: string;
}

export interface CommentEmailRecipients {
  cc: CommentEmailRecipient[];
  bcc: CommentEmailRecipient[];
}

export interface CommentMetadata {
  responseSource?: CommentResponseSource;
  email?: CommentMetadataEmail;
  /** Per-comment Cc/Bcc for the outbound comment email. Public comments only. */
  email_recipients?: CommentEmailRecipients;
  /**
   * This comment is the inbound email that opened its ticket. Top-level on purpose:
   * `metadata.email` is stripped for client principals, this marker is not.
   */
  opensTicket?: boolean;
  /** Non-inline attachment count of the opening email. Absent when unknown (and on backfilled rows). */
  attachmentCount?: number;
  [key: string]: unknown;
}

/** Who may read a comment on shared work; see shared/lib/commentAudience.ts. */
export type CommentAudience = 'requester' | 'shared_it' | 'organization_private';

export interface IComment extends TenantEntity {
  /** Safe display identity used by client-portal conversation projections. */
  portal_author?: { name: string; role: 'staff' | 'client' | 'contact' | 'service' | 'collaborator' | 'system'; avatarUrl?: string | null } | null;
  /** Caller-specific edit capability for UUID-redacted portal comments. */
  portal_can_edit?: boolean;
  portal_can_delete?: boolean;
  /** Owner-local attribution and saved labels for a foreign technician. These
   * fields never identify a local login, contact, or avatar. */
  actor_reference_id?: string | null;
  actor_display_name?: string | null;
  actor_organization_name?: string | null;
  comment_id?: string;
  ticket_id?: string;
  thread_id?: string;
  parent_comment_id?: string | null;
  user_id?: string | null;
  contact_id?: string | null;
  author_type: CommentAuthorType;
  note?: string;
  is_internal?: boolean; // Only comments with author_type='internal' can be internal
  /**
   * Write intent for shared (co-managed) work: who may read the new thread. Never a
   * `comments` column; writers strip it and store it on `comment_threads`. Native tenants omit it.
   */
  collaboration_audience?: CommentAudience | null;
  /** Read-time audience of the comment's thread (derived, never persisted on the comment). */
  audience?: CommentAudience;
  is_resolution?: boolean;
  is_system_generated?: boolean;
  /** Principal the author's request came through (EE); `via_principal_name` is its display name. */
  created_via_principal_id?: string | null;
  via_principal_name?: string | null;
  created_at?: string;
  updated_at?: string;
  deleted_at?: string | null;
  markdown_content?: string;
  metadata?: CommentMetadata | null;
  /** Read-time hint for an authorized main-stream comment with published share files. */
  has_published_share_files?: boolean;
  response_source?: CommentResponseSource;
  /** Client-visible comments may be withheld until their scheduled UTC instant. */
  publish_state?: 'published' | 'scheduled' | 'canceled';
  scheduled_publish_at?: string | null;
  scheduled_publish_tz?: string | null;
  published_at?: string | null;
  schedule_job_id?: string | null;
  scheduled_publish_event_id?: string | null;
  scheduled_publish_dispatched_at?: string | null;
  scheduled_response_event_id?: string | null;
  scheduled_previous_response_state?: string | null;
  scheduled_response_dispatched_at?: string | null;
  /** Time logged together with this comment. Read-time, MSP readers with time entry access only; never a column. */
  time_entries?: { entry_id: string; minutes: number }[];
  /** Structured references to external records attached to this comment. */
  external_links?: IExternalEntityLink[];
  /**
   * Read-time provenance from `ticket_bundle_mirrors`; never written by
   * callers. Present only on comments loaded through a conversation loader
   * that joins the mirrors table. The client-portal loader deliberately omits
   * `master_ticket_id` / `master_ticket_number` so a bundle that spans clients
   * never leaks the master's identity.
   */
  bundle_mirror_source?: {
    source_comment_id: string;
    /** MSP loader only; the portal omits master identity on purpose. */
    master_ticket_id?: string | null;
    master_ticket_number?: string | null;
  } | null;
}
