/** Optional EE entry, emitted beside the worker by the EE build. The CE image contains
 * neither the entry nor a static import of EE sources. */
function importEmittedEntry(): Promise<{ registerInboundReplyAcknowledgementRuntime: () => void }> {
  const entry = '../../../ee/server/src/services/email/inboundReplyAcknowledgementRegistration.js';
  return import(entry);
}

export async function registerInboundReplyAckAtBoot(loadEntry = importEmittedEntry): Promise<void> {
  if (!['ee', 'enterprise'].includes(process.env.EDITION?.toLowerCase() ?? '')) return;
  try {
    const { registerInboundReplyAcknowledgementRuntime } = await loadEntry();
    registerInboundReplyAcknowledgementRuntime();
  } catch (error) {
    // Without the check, thanks-only replies reopen tickets. Mail is still processed.
    const { default: logger } = await import('@alga-psa/core/logger');
    logger.error('Failed to register the inbound reply acknowledgment check:', error);
  }
}
