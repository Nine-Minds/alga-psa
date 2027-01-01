import { isCapabilityServed } from '@alga-psa/core/capability';
import { getAdminConnection, tenantDb } from '@alga-psa/db';
import type {
  ProcessInboundEmailInAppInput,
  ProcessInboundEmailInAppOptions,
} from './processInboundEmailInApp';
import type { InboundArtifactDestination } from './processInboundEmailArtifacts';
import type { EmailMessageDetails } from '../../interfaces/inbound-email.interfaces';
import { normalizeRfc822MessageId, TICKET_CONVERSATION_MESSAGE_ID_PREFIX } from './inboundEmailIdentity';
import type { QuarantineReason } from './inboundQuarantineConstants';
import type { InboundQuarantineHold } from './inboundQuarantine';

type AdmissionInput = ProcessInboundEmailInAppInput & {
  replyToken?: string;
  mailbox: { address: string | null; conversationReplyAcceptedAt: Date | null; hasConversationRoutes?: boolean };
  options: ProcessInboundEmailInAppOptions;
};

type AdmissionResult =
  | { outcome: 'not_ours' }
  | { outcome: 'conversation_accepted' }
  | { outcome: 'quarantined'; reason: QuarantineReason; hold?: InboundQuarantineHold };

/** Register in the inbound process, alongside the S5 participation resolver. */
export interface TicketConversationInboundMatcher {
  /** Check the tenant's current Pro entitlement, including downgrades. */
  isTenantEligible(tenantId: string): Promise<boolean>;
  /** A durable acceptance uses options.durableExecution.trx for its effects. */
  match(input: TicketConversationMatchInput): Promise<AdmissionResult>;
  /** Where an accepted reply's files go. Null when its conversation no longer exists. */
  artifactDestination?(input: {
    tenantId: string; providerId: string; messageId: string | null;
  }): Promise<InboundArtifactDestination | null>;
}

const matcherKey = Symbol.for('alga-psa.ticket-conversations.inbound-matcher');
const registry = globalThis as typeof globalThis & { [matcherKey]?: TicketConversationInboundMatcher };

export type TicketConversationMatchInput = AdmissionInput & {
  tokenCandidates: string[];
  referenceIds: string[];
  messageId: string | null;
};

export function registerTicketConversationInboundMatcher(registration: TicketConversationInboundMatcher): () => void {
  registry[matcherKey] = registration;
  return () => {
    if (registry[matcherKey] === registration) delete registry[matcherKey];
  };
}

export function isTicketConversationReplyToken(token: string | undefined): boolean {
  return /^tc1:/i.test(token?.trim() ?? '');
}

// Outbound convention for S25: <alga-tc1.<opaque-id>@<sending-domain>>.
// Recognize the reserved local-part prefix across domains, even for forged IDs.
export { TICKET_CONVERSATION_MESSAGE_ID_PREFIX };

export function isRfc822RoutingId(id: string | null): id is string {
  return Boolean(id && id.length <= 998 && /^[^\s<>@:\x00-\x1f\x7f]+@[a-z0-9.-]+$/.test(id));
}

export function isConversationReference(id: string): boolean {
  return id.toLowerCase().startsWith(TICKET_CONVERSATION_MESSAGE_ID_PREFIX) && id.includes('@');
}

async function hasRetainedConversationIdentity(input: TicketConversationMatchInput): Promise<boolean> {
  const { tenantId, providerId, mailbox, options, referenceIds, messageId } = input;
  const ids = [...new Set([...referenceIds, messageId].filter(isRfc822RoutingId))];
  if (!ids.length) return false;

  // An edition change can keep the old Pro tables and stamps. A Community
  // schema can also have a mailbox stamp without either optional table.
  const connection = options.durableExecution?.trx ?? await getAdminConnection();
  const db = tenantDb(connection, tenantId);
  const routes = 'email_conversation_outbound_routes';
  const receipts = 'email_conversation_inbound_receipts';
  if (mailbox.hasConversationRoutes && await connection.schema.hasTable(routes)
    && await db.table(routes).where({ receiving_provider_id: providerId }).whereIn('message_id', ids).first('message_id')) return true;

  return mailbox.conversationReplyAcceptedAt != null && await connection.schema.hasTable(receipts) && Boolean(await db.table(receipts)
    .where({ provider_id: providerId }).whereIn('message_id', ids).whereNotNull('publication_id').first('message_id'));
}

// Keep malformed markers as evidence so a valid marker cannot mask one.
function textTokens(text: string, includeRawAttributes = true): string[] {
  return [
    ...Array.from(text.matchAll(/(?:\[ALGA-REPLY-TOKEN[\s>]+|ALGA-REPLY-TOKEN:\s*|^\s*(?:>[\t ]*)*)(tc1:[^\s\]<>]*)/gim),
      (match) => match[1]),
    ...Array.from(text.matchAll(/<!--\s*alga:reply-token:\s*(tc1:[^\s<>]*?)\s*-->/gi),
      (match) => match[1]),
    ...(includeRawAttributes ? Array.from(text.matchAll(/data-alga-reply-token\s*=\s*(?:["']\s*)?(tc1:[^\s"'<>]*)/gi),
      (match) => match[1]) : []),
  ];
}

const documentLevelTag = /<(?:html|head|body)(?=[\t\n\f\r />])/i;
const htmlTokenAttribute = /data-alga-reply-token\s*=/i;

const htmlTextBoundaries = [
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'details', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
].join(', ');

async function htmlTokens(html: string | undefined): Promise<string[]> {
  if (!html) return [];
  const { JSDOM } = await import('jsdom');
  const document = documentLevelTag.test(html) && htmlTokenAttribute.test(html)
    ? new JSDOM(html).window.document
    : undefined;
  const root = document ?? JSDOM.fragment(html);
  const tokens = Array.from(root.querySelectorAll('[data-alga-reply-token]'),
    (element) => element.getAttribute('data-alga-reply-token')?.trim() ?? '');
  const walker = root.ownerDocument?.createTreeWalker(root, 128) ?? document?.createTreeWalker(root, 128);
  while (walker?.nextNode()) {
    const match = walker.currentNode.nodeValue?.match(/^\s*alga:reply-token:\s*(.*?)\s*$/is);
    if (match) tokens.push(match[1]);
  }

  // Preserve inline formatting without joining adjacent blocks or table cells.
  for (const element of root.querySelectorAll('script, style, template, img, input, iframe, audio, video')) {
    element.replaceWith(' ');
  }
  for (const element of root.querySelectorAll(htmlTextBoundaries)) {
    element.before('\n');
    element.after('\n');
  }
  const visibleText = ((document?.documentElement ?? root).textContent ?? '').replace(/\u00a0/g, ' ');
  // A visible string that describes an attribute is not itself an attribute.
  tokens.push(...textTokens(visibleText, false));
  return tokens.filter(isTicketConversationReplyToken);
}

function inboundRfcMessageId(emailData: EmailMessageDetails): string | null {
  // Gmail's legacy adapter uses the opaque API ID as emailData.id. The RFC
  // header is the identity shared with MIME parsing and conversation receipts.
  const gmailMessageId = emailData.provider === 'google' && Object.entries(emailData.headers ?? {})
    .find(([name]) => name.toLowerCase() === 'message-id')?.[1];
  return normalizeRfc822MessageId(gmailMessageId || emailData.id);
}

/**
 * The file destination of an accepted reply. No rollout or tier gate: the message
 * is already recorded. Throws when this process has no matcher, so a durable job
 * retries elsewhere or later.
 */
export async function openTicketConversationArtifactDestination(input: {
  tenantId: string; providerId: string; emailData: EmailMessageDetails;
}): Promise<InboundArtifactDestination | null> {
  const open = registry[matcherKey]?.artifactDestination;
  if (!open) throw new Error('ticket_conversation_artifact_destination_unregistered');
  return open({
    tenantId: input.tenantId, providerId: input.providerId, messageId: inboundRfcMessageId(input.emailData),
  });
}

export async function admitTicketConversationInbound(input: AdmissionInput): Promise<AdmissionResult> {
  const { emailData, replyToken, mailbox, tenantId } = input;
  const referenceValues = [
    emailData.inReplyTo,
    ...(emailData.references ?? []),
    ...Object.entries(emailData.headers ?? {})
      .filter(([name]) => /^(in-reply-to|references)$/i.test(name)).map(([, value]) => value),
  ];
  const referenceIds = [...new Set(referenceValues.flatMap((value) =>
    (value?.match(/<[^<>]*>|[^\s<>]+/g) ?? []).map(normalizeRfc822MessageId))
    .filter((id): id is string => Boolean(id)))];
  const tokenCandidates = [...new Set([
    ...textTokens(emailData.body?.text ?? ''),
    ...await htmlTokens(emailData.body?.html),
    ...(isTicketConversationReplyToken(replyToken) ? [replyToken!.trim()] : []),
  ])];
  const messageId = inboundRfcMessageId(emailData);
  const explicitEvidence = tokenCandidates.length > 0 || referenceIds.some(isConversationReference)
    || (messageId !== null && isConversationReference(messageId));
  const lookupPossible = (mailbox.hasConversationRoutes || mailbox.conversationReplyAcceptedAt != null)
    && (referenceIds.some(isRfc822RoutingId) || isRfc822RoutingId(messageId));
  if (!explicitEvidence && !lookupPossible) return { outcome: 'not_ours' };

  const matchInput = { ...input, tokenCandidates, referenceIds, messageId };
  const registered = registry[matcherKey];
  if (!registered
    || !await isCapabilityServed('ticket-conversations', tenantId)
    || !await registered.isTenantEligible(tenantId)) {
    return explicitEvidence || await hasRetainedConversationIdentity(matchInput)
      ? { outcome: 'quarantined', reason: 'conversation_reply_unserved' }
      : { outcome: 'not_ours' };
  }
  const result = await registered.match(matchInput);
  switch (result.outcome) {
    case 'not_ours':
    case 'conversation_accepted':
    case 'quarantined':
      return result;
    default:
      throw new Error('unexpected_ticket_conversation_admission');
  }
}
