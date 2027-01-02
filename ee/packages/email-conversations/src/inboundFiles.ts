import { CONVERSATION_FILE_MAX_BYTES } from '@alga-psa/conversations';
import { tenantDb } from '@alga-psa/db';
import type { bindInboundConversationFileWriter } from '@alga-psa/conversations/server';
import {
  isRfc822RoutingId, TICKET_CONVERSATION_MESSAGE_ID_PREFIX, type TicketConversationInboundMatcher,
} from '@alga-psa/shared/services/email/ticketConversationInboundAdmission';
import { fileNameCarriesReplyRouting } from './replyRouting';

/** A file can carry our reply token, as the returned original in a bounce does. */
function carriesReplyRouting(mimeType: string, content: Buffer): boolean {
  const bytes = content.toString('latin1');
  if (/tc1:[0-9a-f]{64}/i.test(bytes)) return true;
  // An attached email may hold the token encoded; its plain headers still name our message.
  return /^(message\/|text\/rfc822-headers)/i.test(mimeType)
    && bytes.toLowerCase().includes(`<${TICKET_CONVERSATION_MESSAGE_ID_PREFIX.toLowerCase()}`);
}

/** Where the files of one accepted reply go: the message its inbound receipt names. */
export function createInboundArtifactDestination(
  writer: ReturnType<typeof bindInboundConversationFileWriter>,
): NonNullable<TicketConversationInboundMatcher['artifactDestination']> {
  return async ({ tenantId, providerId, messageId }) => {
    if (!isRfc822RoutingId(messageId)) return null;
    const { getAdminConnection } = await import('@alga-psa/db/admin');
    const db = await getAdminConnection();
    const receipt = await tenantDb(db, tenantId).table('email_conversation_inbound_receipts')
      .where({ provider_id: providerId, message_id: messageId }).whereNotNull('publication_id')
      .first('conversation_id', 'publication_id');
    if (!receipt) return null;
    const message = { tenant: tenantId, conversationId: receipt.conversation_id, operationId: receipt.publication_id };

    return {
      maxBytes: CONVERSATION_FILE_MAX_BYTES,
      async write(file) {
        if (fileNameCarriesReplyRouting(file.fileName) || carriesReplyRouting(file.mimeType, file.content)) {
          return { skipped: 'attachment_contains_reply_routing' };
        }
        try {
          const result = await writer.attach(db, message, file);
          return result.status === 'stored' ? { fileId: result.fileId } : { skipped: 'conversation_unavailable' };
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          if (code === 'FILE_LIMIT_EXCEEDED') return { skipped: 'attachment_limit_exceeded' };
          if (code === 'INVALID_FILE') return { skipped: 'attachment_invalid_name_or_type' };
          throw error;
        }
      },
      settle: (ids) => writer.settle(db, message, ids),
      refuse: (files) => writer.refuse(db, message, files),
      abandon: (ids) => writer.abandon(db, message, ids),
      pending: () => writer.pending(db, message),
    };
  };
}
