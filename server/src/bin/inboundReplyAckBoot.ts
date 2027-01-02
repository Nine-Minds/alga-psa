import { isEnterprise } from '@alga-psa/core/features';

/** The standalone TS runner has no Next edition alias overrides, so `@ee` is the CE stub. */
export async function registerInboundReplyAckAtBoot(): Promise<void> {
  if (!isEnterprise) return;
  try {
    const entry = '../../../ee/server/src/services/email/inboundReplyAcknowledgementRegistration.js';
    const { registerInboundReplyAcknowledgementRuntime } = await import(entry);
    registerInboundReplyAcknowledgementRuntime();
  } catch (error) {
    console.error('[UnifiedInboundEmailQueueConsumer] Failed to register the inbound reply acknowledgment check:', error);
  }
}
