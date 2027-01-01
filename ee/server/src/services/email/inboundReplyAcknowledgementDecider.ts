import type { InboundReplyAcknowledgementDecider } from '@alga-psa/shared/services/email/inboundReplyAcknowledgementDecider';

import { notifyAiCreditsUnavailable } from '../../lib/aiGateway/notifications';
import { createInboundReplyAcknowledgementCore } from './inboundReplyAcknowledgementCore';

const eeDecider = createInboundReplyAcknowledgementCore({
  onCreditsUnavailable: (tenantId, error) => notifyAiCreditsUnavailable(tenantId, 'email-reply-ack', error),
});

export function createInboundReplyAcknowledgementDecider(): InboundReplyAcknowledgementDecider {
  return eeDecider;
}
