/** Optional EE entry, emitted beside the worker by the EE build. The CE image contains
 * neither the entry nor a static import of EE sources. */
export async function registerInboundReplyAckAtBoot(): Promise<void> {
  if (!['ee', 'enterprise'].includes(process.env.EDITION?.toLowerCase() ?? '')) return;
  try {
    const entry = '../../../ee/server/src/services/email/inboundReplyAcknowledgementRegistration.js';
    const { registerInboundReplyAcknowledgementRuntime } = await import(entry);
    registerInboundReplyAcknowledgementRuntime();
  } catch (error) {
    // Without the check, thanks-only replies reopen tickets. Mail is still processed.
    const { default: logger } = await import('@alga-psa/core/logger');
    logger.error('Failed to register the inbound reply acknowledgment check:', error);
  }
}
