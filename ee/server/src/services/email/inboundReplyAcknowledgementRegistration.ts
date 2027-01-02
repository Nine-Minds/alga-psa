/**
 * Optional boot entry for processes whose build resolves `@ee` to the CE stub: the mail
 * service and the standalone inbound queue consumer.
 */
import { registerInboundReplyAcknowledgementDecider } from '@alga-psa/shared/services/email/inboundReplyAcknowledgementDecider';

import { createInboundReplyAcknowledgementCore } from './inboundReplyAcknowledgementCore';

export function registerInboundReplyAcknowledgementRuntime(): void {
  registerInboundReplyAcknowledgementDecider(createInboundReplyAcknowledgementCore({
    // These processes cannot load the notifications package; the reply records the failure.
    onCreditsUnavailable: async (tenantId, error) => {
      console.warn('[email-reply-ack] AI credits are unavailable', { tenantId, reason: error.reason });
    },
  }));
}
