import { isCapabilityServed } from '@alga-psa/core/capability';
import { htmlToVisibleText } from '../../lib/email/replyParser';
import type {
  ProcessInboundEmailInAppInput,
  ProcessInboundEmailInAppOptions,
} from './processInboundEmailInApp';
import { normalizeRfc822MessageId } from './inboundEmailIdentity';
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
export const TICKET_CONVERSATION_MESSAGE_ID_PREFIX = 'alga-tc1.';

function hasConversationReference(value?: string): boolean {
  return (value?.match(/<[^<>]*>|[^\s<>]+/g) ?? []).some((candidate) => {
    const id = normalizeRfc822MessageId(candidate)?.toLowerCase();
    return Boolean(id?.startsWith(TICKET_CONVERSATION_MESSAGE_ID_PREFIX) && id.includes('@'));
  });
}

// Look at all token markers, including ones displaced by the parser's single
// selected token or containing characters its native token grammar rejects.
const conversationTokenMarker = /(?:\[ALGA-REPLY-TOKEN[\s>]+|ALGA-REPLY-TOKEN:\s*|data-alga-reply-token\s*=\s*(?:["']\s*)?|<!--\s*alga:reply-token:\s*)tc1:/i;
const standaloneConversationToken = /^[\t ]*(?:>[\t ]*)*tc1:\S*[\t ]*$/im;

const htmlTokenAttribute = /\bdata-alga-reply-token\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi;
const numericHtmlReference = /&#(x?)([0-9a-f]+);/gi;

async function hasHtmlConversationToken(html: string | undefined): Promise<boolean> {
  if (!html) return false;
  // Hidden attributes and comments disappear from visible text. Check both forms
  // so multipart messages cannot mask HTML evidence with an ordinary text part.
  if (conversationTokenMarker.test(html)) return true;
  for (const [attribute] of html.matchAll(htmlTokenAttribute)) {
    if (!attribute.includes('&')) continue;
    const { JSDOM } = await import('jsdom');
    const element = JSDOM.fragment(`<div ${attribute}></div>`).firstElementChild;
    if (isTicketConversationReplyToken(element?.getAttribute('data-alga-reply-token') ?? undefined)) return true;
  }

  // The legacy projection uses String.fromCodePoint. Replace out-of-range
  // references in the admission copy so later markers remain discoverable.
  const visibleText = htmlToVisibleText(html.replace(numericHtmlReference, (reference, hex, digits) =>
    parseInt(digits, hex ? 16 : 10) > 0x10FFFF ? '\uFFFD' : reference));
  return conversationTokenMarker.test(visibleText) || standaloneConversationToken.test(visibleText);
}

export async function admitTicketConversationInbound(input: AdmissionInput): Promise<AdmissionResult> {
  const { emailData, replyToken, mailbox, tenantId } = input;
  const text = emailData.body?.text ?? '';
  const hasEvidence = mailbox.conversationReplyAcceptedAt != null
    || isTicketConversationReplyToken(replyToken)
    || conversationTokenMarker.test(text)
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
