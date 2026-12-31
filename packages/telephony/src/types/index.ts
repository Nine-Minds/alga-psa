import { z } from 'zod';

/**
 * Vendor-neutral call model. Every adapter (Teams Phone today, Twilio/Ringotel
 * later) maps its provider payload onto this shape before the core sees it, so
 * matching, ingestion and the UI never learn a vendor's vocabulary.
 */

export const CALL_DIRECTIONS = ['inbound', 'outbound', 'missed'] as const;
export type CallDirection = (typeof CALL_DIRECTIONS)[number];

export const CALL_MODALITIES = ['audio', 'video'] as const;
export type CallModality = (typeof CALL_MODALITIES)[number];

export const CALL_MATCH_STATUSES = ['matched', 'ambiguous', 'unmatched', 'resolved'] as const;
export type CallMatchStatus = (typeof CALL_MATCH_STATUSES)[number];

export const TELEPHONY_PROVIDERS = ['teams-phone', '3cx', 'yeastar', 'zoom-phone'] as const;
export type TelephonyProviderKind = (typeof TELEPHONY_PROVIDERS)[number];

export const canonicalPhoneNumberSchema = z.object({
  raw: z.string().nullable().optional(),
  e164: z.string().nullable().optional(),
});

export type CanonicalPhoneNumber = z.infer<typeof canonicalPhoneNumberSchema>;

export const canonicalCallRecordSchema = z.object({
  provider: z.string().min(1),
  providerCallId: z.string().min(1),
  direction: z.enum(CALL_DIRECTIONS),
  callerNumber: canonicalPhoneNumberSchema.optional(),
  calleeNumber: canonicalPhoneNumberSchema.optional(),
  organizerUserId: z.string().nullable().optional(),
  startedAt: z.string().datetime({ offset: true }).nullable().optional(),
  endedAt: z.string().datetime({ offset: true }).nullable().optional(),
  durationSeconds: z.number().int().nonnegative().nullable().optional(),
  modality: z.enum(CALL_MODALITIES).nullable().optional(),
  raw: z.record(z.string(), z.unknown()).optional(),
});

export type CanonicalCallRecord = z.infer<typeof canonicalCallRecordSchema>;

export interface CallMatchCandidate {
  contactId?: string | null;
  clientId?: string | null;
  contactName?: string | null;
  clientName?: string | null;
  source: 'contact_phone' | 'client_location_phone' | 'contact_email' | 'contact_entity';
}

export interface CallMatchResult {
  status: CallMatchStatus;
  contactId: string | null;
  clientId: string | null;
  candidates: CallMatchCandidate[];
}

/**
 * Vendor-neutral live-chat model (3CX chat journaling first). The adapter
 * mints `providerChatId` so a re-delivered report is idempotent.
 */
export const canonicalChatRecordSchema = z.object({
  provider: z.string().min(1),
  providerChatId: z.string().min(1),
  agentEmail: z.string(),
  number: z.string().optional(),
  email: z.string().optional(),
  name: z.string().optional(),
  queueExtension: z.string().optional(),
  startedAt: z.string().datetime({ offset: true }),
  endedAt: z.string().datetime({ offset: true }).optional(),
  durationSeconds: z.number().int().nonnegative().optional(),
  messages: z.string(),
  entityId: z.string().optional(),
  entityType: z.string().optional(),
  raw: z.record(z.string(), z.unknown()).optional(),
});

export type CanonicalChatRecord = z.infer<typeof canonicalChatRecordSchema>;

export interface TelephonyCallRecordRow {
  tenant: string;
  call_record_id: string;
  provider: string;
  provider_call_id: string;
  direction: CallDirection;
  caller_number_raw: string | null;
  caller_number_e164: string | null;
  callee_number_raw: string | null;
  callee_number_e164: string | null;
  organizer_user_id: string | null;
  modality: string | null;
  started_at: string | Date | null;
  ended_at: string | Date | null;
  duration_seconds: number | null;
  match_status: CallMatchStatus;
  matched_contact_id: string | null;
  matched_client_id: string | null;
  match_candidates: CallMatchCandidate[];
  interaction_id: string | null;
  ticket_id: string | null;
  /**
   * Where this call stands with the automatic ticket: null (nothing owed or
   * nothing to say), 'deferred' (a technician is writing one by hand),
   * 'done', or 'skipped'.
   */
  auto_ticket_state: 'deferred' | 'done' | 'skipped' | null;
  raw: Record<string, unknown>;
  artifact_status: CallArtifactStatus;
  ticket_unlinked?: boolean;
  voicemail_ticket_due_at?: string | Date | null;
  artifact_fetch_attempts: number;
  last_artifact_fetch_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface TelephonyChatRecordRow {
  tenant: string;
  chat_record_id: string;
  provider: string;
  provider_chat_id: string;
  agent_user_id: string | null;
  party_number_raw: string | null;
  party_number_e164: string | null;
  party_email: string | null;
  party_name: string | null;
  queue_extension: string | null;
  started_at: string | Date | null;
  ended_at: string | Date | null;
  duration_seconds: number | null;
  messages: string;
  match_status: CallMatchStatus;
  matched_contact_id: string | null;
  matched_client_id: string | null;
  match_candidates: CallMatchCandidate[];
  interaction_id: string | null;
  raw: Record<string, unknown>;
  created_at: string | Date;
  updated_at: string | Date;
}

export const CALL_ARTIFACT_TYPES = ['recording', 'transcript', 'voicemail'] as const;
export type CallArtifactType = (typeof CALL_ARTIFACT_TYPES)[number];

/**
 * Capture state of a call's recording/transcript: `pending` until artifacts
 * show up (Teams publishes them minutes after the call), `ready` once we
 * persisted at least one, `none` when the window closed with nothing — which
 * is the normal outcome, since Teams Phone recording is off by default.
 */
export const CALL_ARTIFACT_STATUSES = ['pending', 'ready', 'none'] as const;
export type CallArtifactStatus = (typeof CALL_ARTIFACT_STATUSES)[number];

export interface CallArtifactPayload {
  artifactType: CallArtifactType;
  providerArtifactId: string;
  contentUrl: string | null;
  createdDateTime: string | null;
  transcriptContent?: string;
  /** Provider-side summary of the call, appended to the interaction notes. */
  summary?: string | null;
}

export interface TelephonyCallArtifactRow {
  tenant: string;
  artifact_id: string;
  call_record_id: string;
  artifact_type: CallArtifactType;
  filed_ticket_ids?: string[];
  provider_artifact_id: string;
  content_url: string | null;
  document_id: string | null;
  file_id: string | null;
  /** Why this media can never be stored; it is not fetched again. */
  failure_reason?: string | null;
  created_date_time: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export type TelephonyProviderStatus = 'not_configured' | 'active' | 'disabled' | 'error';

export interface TelephonyProviderRow {
  tenant: string;
  provider_id: string;
  provider: string;
  status: TelephonyProviderStatus;
  config: Record<string, unknown>;
  auto_create_tickets: boolean;
  /**
   * Which kinds of call the automatic ticket is for (`answered_incoming`,
   * `missed`, `outgoing`). Null — every row before an admin ticked a box — means
   * every matched call, which is what the toggle alone always meant.
   */
  auto_ticket_directions: string[] | null;
  voicemail_create_tickets: boolean;
  subscription_id: string | null;
  subscription_expires_at: string | Date | null;
  webhook_secret: string | null;
  last_error: string | null;
  last_notification_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export * from './incomingCall';
