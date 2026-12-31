import { isCapabilityServed } from '@alga-psa/core/capability';
import type {
  ProcessInboundEmailInAppInput,
  ProcessInboundEmailInAppOptions,
} from './processInboundEmailInApp';
import { normalizeRfc822MessageId, TICKET_CONVERSATION_MESSAGE_ID_PREFIX } from './inboundEmailIdentity';
import type { QuarantineReason } from './inboundQuarantineConstants';

type AdmissionInput = ProcessInboundEmailInAppInput & {
  replyToken?: string;
  mailbox: { address: string | null; conversationReplyAcceptedAt: Date | null };
  options: ProcessInboundEmailInAppOptions;
};

type AdmissionResult =
  | { outcome: 'not_ours' }
  | { outcome: 'conversation_accepted' }
  | { outcome: 'quarantined'; reason: QuarantineReason };

/** Register in the inbound process, alongside the S5 participation resolver. */
export interface TicketConversationInboundMatcher {
  /** Check the tenant's current Pro entitlement, including downgrades. */
  isTenantEligible(tenantId: string): Promise<boolean>;
  /** A durable acceptance uses options.durableExecution.trx for its effects. */
  match(input: AdmissionInput): Promise<AdmissionResult>;
}

let matcher: TicketConversationInboundMatcher | undefined;

export function registerTicketConversationInboundMatcher(registration: TicketConversationInboundMatcher): () => void {
  matcher = registration;
  return () => {
    if (matcher === registration) matcher = undefined;
  };
}

export function isTicketConversationReplyToken(token: string | undefined): boolean {
  return /^tc1:/i.test(token?.trim() ?? '');
}

// Outbound convention for S25: <alga-tc1.<opaque-id>@<sending-domain>>.
// Recognize the reserved local-part prefix across domains, even for forged IDs.
export { TICKET_CONVERSATION_MESSAGE_ID_PREFIX };

function hasConversationReference(value?: string): boolean {
  return (value?.match(/<[^<>]*>|[^\s<>]+/g) ?? []).some((candidate) => {
    const id = normalizeRfc822MessageId(candidate)?.toLowerCase();
    return Boolean(id?.startsWith(TICKET_CONVERSATION_MESSAGE_ID_PREFIX) && id.includes('@'));
  });
}

// Look at all token markers, including ones displaced by the parser's single
// selected token or containing characters its native token grammar rejects.
const conversationTokenMarker = /(?:\[ALGA-REPLY-TOKEN[\s>]+|ALGA-REPLY-TOKEN:\s*|<!--\s*alga:reply-token:\s*)tc1:/i;
const rawConversationTokenAttribute = /data-alga-reply-token\s*=\s*(?:["']\s*)?tc1:/i;
const standaloneConversationToken = /^[\t ]*(?:>[\t ]*)*tc1:\S*[\t ]*$/im;
const documentLevelTag = /<(?:html|head|body)(?=[\t\n\f\r />])/i;
const htmlTokenAttribute = /data-alga-reply-token\s*=/i;

const htmlTextBoundaries = [
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'details', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
].join(', ');

async function hasHtmlConversationToken(html: string | undefined): Promise<boolean> {
  if (!html) return false;
  // Preserve raw evidence, including hidden token comments.
  if (conversationTokenMarker.test(html) || rawConversationTokenAttribute.test(html)) return true;

  const { JSDOM } = await import('jsdom');
  // Fragment parsing drops document-level tags and their attributes. Use the
  // document parser when those tags could carry a token.
  const document = html.includes('&') && documentLevelTag.test(html) && htmlTokenAttribute.test(html)
    ? new JSDOM(html).window.document
    : undefined;
  const root = document ?? JSDOM.fragment(html);
  for (const element of root.querySelectorAll('[data-alga-reply-token]')) {
    if (isTicketConversationReplyToken(element.getAttribute('data-alga-reply-token') ?? undefined)) return true;
  }

  // Leave inline formatting contiguous, while separating blocks, table cells,
  // line breaks and non-text elements that would otherwise join unrelated text.
  for (const element of root.querySelectorAll('script, style, template, img, input, iframe, audio, video')) {
    element.replaceWith(' ');
  }
  for (const element of root.querySelectorAll(htmlTextBoundaries)) {
    element.before('\n');
    element.after('\n');
  }
  const visibleText = ((document?.documentElement ?? root).textContent ?? '').replace(/\u00a0/g, ' ');
  return conversationTokenMarker.test(visibleText) || standaloneConversationToken.test(visibleText);
}

export async function admitTicketConversationInbound(input: AdmissionInput): Promise<AdmissionResult> {
  const { emailData, replyToken, mailbox, tenantId } = input;
  const text = emailData.body?.text ?? '';
  const hasEvidence = mailbox.conversationReplyAcceptedAt != null
    || isTicketConversationReplyToken(replyToken)
    || conversationTokenMarker.test(text)
    || rawConversationTokenAttribute.test(text)
    || standaloneConversationToken.test(text)
    || hasConversationReference(emailData.inReplyTo)
    || emailData.references?.some(hasConversationReference)
    || Object.entries(emailData.headers ?? {}).some(([name, value]) =>
      /^(in-reply-to|references)$/i.test(name) && hasConversationReference(value))
    || await hasHtmlConversationToken(emailData.body?.html);

  if (!hasEvidence) return { outcome: 'not_ours' };

  const registered = matcher;
  if (!registered
    || !await isCapabilityServed('ticket-conversations', tenantId)
    || !await registered.isTenantEligible(tenantId)) {
    return { outcome: 'quarantined', reason: 'conversation_reply_unserved' };
  }
  const result = await registered.match(input);
  switch (result.outcome) {
    case 'not_ours':
    case 'conversation_accepted':
    case 'quarantined':
      return result;
    default:
      throw new Error('unexpected_ticket_conversation_admission');
  }
}
