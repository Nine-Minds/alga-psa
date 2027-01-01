import type { InboundReplyAcknowledgementDecider } from '@alga-psa/shared/services/email/inboundReplyAcknowledgementDecider';

import { createInboundReplyAcknowledgementCore } from './inboundReplyAcknowledgementCore';

const eeDecider = createInboundReplyAcknowledgementCore({
  // Loaded only when needed: if the notifications package cannot load, the check must still run.
  onCreditsUnavailable: async (tenantId, error) => {
    const { notifyAiCreditsUnavailable } = await import('../../lib/aiGateway/notifications');
    await notifyAiCreditsUnavailable(tenantId, 'email-reply-ack', error);
  },
});

export function createInboundReplyAcknowledgementDecider(): InboundReplyAcknowledgementDecider {
  return eeDecider;
}
