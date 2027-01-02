/**
 * Server-only entry of the conversation engine (knex). Client code imports
 * `@alga-psa/conversations`, which carries types and constants only.
 *
 * Importing it registers the Community conversation kind, the conversation file owner,
 * `ticket-conversations` participation and the saved-draft file retention hook. It opens no
 * connection. The owner's access provider is registered by the owning package
 * (`@alga-psa/tickets/lib/conversations/registerTicketConversationAccess`); without one every
 * record is denied.
 *
 * Run file cleanup through this entry, not `/files`, so that it never runs without the hook.
 */
import { INTERNAL_CONVERSATION_KIND, registerConversationKind } from './kinds';
import './participation';
import './files/conversationOwner';
import './files/draftRetention';

registerConversationKind(INTERNAL_CONVERSATION_KIND);

export * from './types';
export * from './errors';
export * from './kinds';
export * from './access';
export * from './gate';
export * from './conversations';
export {
  TICKET_CONVERSATIONS_CAPABILITY, ticketConversationParticipants, registerTicketConversationsParticipation,
} from './participation';
export {
  assertMentionsReadable, bindInboundConversationFileWriter, bindInboundConversationPublisher, bindReviewedConversationPublisher, canReadConversation, publishConversationAiExchange,
  publishConversationMessage,
} from './messages';
export { prepareConversationMessageFiles } from './messageFiles';
export { registerConversationFileOwnerAccess } from './files/conversationOwner';
export { cleanupConversationFiles, createConversationFileCleanupAdapter } from './files/cleanup';
export { ConversationFileError, isConversationFileError, type ConversationFileErrorCode } from './files/errors';
export { recordConversationMessageAttention, type ConversationMessageAttention } from './attention';
export {
  listConversationAttention, acknowledgeConversationMessages, setConversationFollowing, setConversationStatus,
} from './viewerAttention';
export {
  consumePreparedConversationDraft, describePreparedConversationDraftFiles, discardConversationDraft, getConversationDraft, lockConversationDraftRevision, publishConversationDraft,
  registerConversationDraftExtensionField, saveConversationDraft, savePreparedConversationDraft,
} from './drafts';
export { reconcileConversationMessageEvents } from './messageWorkflowDelivery';
export { registerConversationNotificationDispatcher, type ConversationNotificationKey } from './messageNotificationDispatch';
export type { PrepareConversationShareInput } from './sharing';

/** Sharing is an editor action. Worker boot only needs the common writer. */
export async function prepareConversationShare(...args: Parameters<typeof import('./sharing').prepareConversationShare>) {
  const sharing = await import('./sharing');
  return sharing.prepareConversationShare(...args);
}
export { listConversationShareDetails, getConversationShareOrigin, type ConversationShareDetails, type ConversationShareOrigin } from './shareLineage';
export { listConversationShareFiles, readReadableTicketDocuments } from './shareFiles';
export { missingInboundFileNames, refusedInboundFiles } from './files/inboundMessageFile';
export type { InboundFileRefusal } from '@alga-psa/shared/services/email/inboundFileRefusal';
