// Client-safe: types and constants only. No knex, node or next imports.

/** Named conversations never use `requester`: that audience is the ticket's main stream. */
export const CONVERSATION_AUDIENCES = ['organization_private', 'shared_it'] as const;
export type ConversationAudience = (typeof CONVERSATION_AUDIENCES)[number];

export type ConversationStatus = 'open' | 'done';

/**
 * Where a message came from, stated by whoever writes it. It decides attention:
 *   internal_post   a user posted in the app    : unread; does not reopen
 *   external_reply  an accepted outside reply   : unread; reopens a Done conversation
 *   automated_mail, ai, system                  : no unread state, no reopen
 */
export const CONVERSATION_MESSAGE_ORIGINS = ['internal_post', 'external_reply', 'automated_mail', 'ai', 'system'] as const;
export type ConversationMessageOrigin = (typeof CONVERSATION_MESSAGE_ORIGINS)[number];

/** `default` means the viewer never chose, which is not the same as an explicit `off`. */
export type ConversationFollowState = 'default' | 'on' | 'off';

export interface ConversationAttention {
  conversationId: string;
  status: ConversationStatus;
  /** Messages by others, not deleted, past the viewer's read position. */
  unreadCount: number;
  /** The viewer has an active personal draft in this named conversation. */
  hasDraft: boolean;
  readPosition: number;
  follow: ConversationFollowState;
}

/** How a message leaves a conversation of this kind.
 *   post          written directly by the Community writer; emails nobody outside.
 *   reviewed_send only through the kind's own review-and-send path. */
export type ConversationPublishMode = 'post' | 'reviewed_send';

export interface ConversationKindDefinition {
  kind: string;
  /** Audiences a conversation of this kind may be created with. */
  audiences: readonly ConversationAudience[];
  publish: ConversationPublishMode;
  /** Id of the composer the UI mounts for this kind. */
  composer: string;
}

/** The record that owns conversations. `tenant` is the tenant that stores it and scopes every statement. */
export interface ConversationOwnerRef {
  tenant: string;
  ownerType: string;
  ownerId: string;
}

/** Who is asking. Take both ids from the authenticated session or API key, never from input. */
export interface ConversationActor {
  tenant: string;
  userId: string;
  /** Set for API-key requests so that key's authorization narrowing applies. */
  apiKeyId?: string | null;
}

export interface Conversation {
  conversationId: string;
  tenant: string;
  ownerType: string;
  ownerId: string;
  name: string;
  /** May name a kind this process has not registered. See `kindRegistered`. */
  kind: string;
  audience: ConversationAudience;
  status: ConversationStatus;
  revision: number;
  attentionVersion: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** False when no edition registered this kind here: the conversation reads as text and is read-only. */
  kindRegistered: boolean;
  /** `kindRegistered`, and the asking actor may write to the owning record. */
  canPost: boolean;
}

export interface CreateConversationInput {
  name: string;
  kind: string;
  audience: ConversationAudience;
  /** Caller-supplied idempotency key, unique per tenant. */
  creationOperationId: string;
  /** Validated by the registered kind when it has additional creation inputs. */
  kindInput?: unknown;
}

export interface PostConversationMessageInput {
  /** Plain text or the serialized rich-text document used by ticket comments. */
  content: string;
  /** Caller-supplied idempotency key, unique per tenant for message publication. */
  operationId: string;
  /** The author's staged uploads to attach, in order. See `prepareConversationMessageFiles`. */
  fileIds?: readonly string[];
}

export interface ReplyToConversationMessageInput extends PostConversationMessageInput {
  parentCommentId: string;
}

export interface ConversationMessagePublication {
  commentId: string;
  threadId: string;
}

export type DraftExtensionValue = string | number | boolean | null |
  DraftExtensionValue[] | { [key: string]: DraftExtensionValue };

export interface ConversationDraftPayload {
  content: string;
  parentCommentId: string | null;
  selectedFileIds: string[];
  extensionFields: Record<string, DraftExtensionValue>;
}

export interface ConversationDraft {
  /** Set on request for an untouched prepared plain-text revision. */
  contentFormat?: 'plain-text';
  /** Zero means no row. The first save or discard creates revision one. */
  revision: number;
  /** Null after discard or publish, or before the first save. */
  payload: ConversationDraftPayload | null;
}

export interface SaveConversationDraftInput {
  expectedRevision: number;
  payload: ConversationDraftPayload;
}

export interface PublishConversationDraftInput {
  revision: number;
  operationId: string;
}

/** The published native comment that consumes this prepared main-stream revision. */
export interface ConsumePreparedConversationDraftInput {
  revision: number;
  commentId: string;
}

export const CONVERSATION_ERROR_CODES = [
  'CONVERSATION_UNAVAILABLE', 'INVALID_CONVERSATION', 'CONVERSATION_NOT_FOUND', 'CONVERSATION_FORBIDDEN',
  'CONVERSATION_NOT_SUPPORTED', 'CONVERSATION_KIND_UNAVAILABLE', 'CONVERSATION_AUDIENCE_NOT_ALLOWED',
  'CONVERSATION_OPERATION_CONFLICT', 'INVALID_CONVERSATION_MESSAGE', 'CONVERSATION_PARENT_NOT_FOUND',
  'CONVERSATION_MENTION_NOT_ALLOWED', 'INVALID_CONVERSATION_DRAFT', 'CONVERSATION_DRAFT_CONFLICT',
  'CONVERSATION_DRAFT_COMMENT_NOT_FOUND',
] as const;
export type ConversationErrorCode = (typeof CONVERSATION_ERROR_CODES)[number];
