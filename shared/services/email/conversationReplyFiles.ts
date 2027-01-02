import type { EmailMessageDetails } from '../../interfaces/inbound-email.interfaces';
import { processInboundEmailArtifactsBestEffort } from './processInboundEmailArtifacts';
import { openTicketConversationArtifactDestination } from './ticketConversationInboundAdmission';

/**
 * Import after the conversation acceptance commits. True when
 * some are still missing and the caller will run this again.
 *
 * Kept separate from both `processInboundEmailInApp` (which pulls BlockNote and
 * cannot enter server instrumentation) and `processInboundEmailArtifacts`
 * (whose type surface is imported by route-level email HTML rendering).
 */
export async function importConversationReplyFiles(
  tenantId: string,
  providerId: string,
  emailData: EmailMessageDetails,
  mayRetry: boolean
): Promise<boolean> {
  if (!emailData.attachments?.length && !emailData.body?.html) return false;
  const failed = () => console.warn('processInboundEmailInApp: conversation reply file import failed', {
    tenantId, providerId, mayRetry,
  });
  try {
    const destination = await openTicketConversationArtifactDestination({ tenantId, providerId, emailData });
    if (!destination) return false;
    try {
      await processInboundEmailArtifactsBestEffort({
        tenantId, providerId, emailData, scopeLabel: 'reply', destination,
      });
    } catch {
      failed();
    }
    const missing = await destination.pending();
    if (!missing.length) return false;
    if (mayRetry) return true;
    await destination.abandon(missing);
    return false;
  } catch {
    // The message already lists its files, so readers are told even if this is the last look.
    failed();
    return mayRetry;
  }
}
