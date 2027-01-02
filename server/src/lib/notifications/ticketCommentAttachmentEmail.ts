import { canReadTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { mainStreamCommentSql } from '@alga-psa/shared/lib/commentAudience';
import type { Knex } from 'knex';
import { tenantDb, runWithTenant, withTransaction } from '@alga-psa/db';
import { authorizeAndRedactDocuments } from '@alga-psa/documents/actions/documentActions';
import { hasPermission } from '@/lib/auth/rbac';
import { StorageService } from '@alga-psa/storage/StorageService';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { getTenantAppBaseUrl } from '@alga-psa/shared/db/tenantAppBaseUrl';
import { formatBlockNoteContent } from '@alga-psa/formatting/blocknoteUtils';
import { claimDelivery, finishDelivery, COMMENT_EMAIL_LEDGER } from '@shared/lib/deliveryLedger';
import { signAttachmentLink } from '@shared/lib/ticketCommentAttachmentToken';
import { listAudienceCommentAttachments, isPublicAttachmentComment } from '@shared/lib/ticketCommentAttachments';
import { resolveContactBoardRestriction } from '@shared/models/contactGroupMembership';
import { providerAttachmentBudget } from './providerAttachmentBudget';
import { resolveCommentEmailAudience, type CommentEmailAudienceDecision } from './ticketCommentEmailAudience';
import { attachmentEmailProse } from './ticketCommentAttachmentProse';
import type { SupportedLocale } from '@alga-psa/core/i18n/config';
import type { EmailAttachment } from '../../types/email.types';

export async function attachmentSigningSecret(): Promise<string> {
  const provider = await getSecretProviderInstance();
  const secret = await provider.getAppSecret('NEXTAUTH_SECRET') || await provider.getAppSecret('nextauth_secret');
  if (!secret) throw new Error('Attachment link signing secret is missing');
  return secret;
}
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]!));

/**
 * The caller has resolved the notification audience. Recheck client membership on retry.
 *
 * With a `commentId`, the audience of the message that quotes that comment is the other way in:
 * whoever is sent the comment is sent its files, so an active watcher, a one-off Cc/Bcc, an agent
 * or a bundle child requester is granted even where client membership alone refuses them. Callers
 * that decide something other than a comment's files (the bundle destination recheck) pass none.
 */
export async function recipientCanReceiveCommentFiles(
  db: Knex, tenant: string, ticketId: string, recipient: string,
  commentId?: string, audience?: CommentEmailAudienceDecision,
): Promise<boolean> {
  if (audience?.admitted) return true;
  if (await recipientMeetsClientFilePolicy(db, tenant, ticketId, recipient)) return true;
  return Boolean(commentId && !audience
    && (await resolveCommentEmailAudience(db, tenant, ticketId, commentId, recipient)).admitted);
}

/** Client membership as the portal decides it, with no reference to any one message's audience. */
async function recipientMeetsClientFilePolicy(db: Knex, tenant: string, ticketId: string, recipient: string): Promise<boolean> {
  const scoped = tenantDb(db, tenant);
  const ticket = await scoped.table('tickets').where({ ticket_id: ticketId }).first();
  if (!ticket) return false;
  const users = await scoped.table('users').whereRaw('lower(email) = ?', [recipient.trim().toLowerCase()]);
  for (const user of users) {
    if (!user.is_inactive && await canReadTicket(db, tenant, user.user_id, ticketId)) return true;
  }
  // Existing accounts must satisfy their current access policy, even if the
  // same mailbox also belongs to a guest contact or default client location.
  if (users.length) return false;
  const contact = await scoped.table('contacts').where({ client_id: ticket.client_id }).whereRaw('lower(email) = ?', [recipient.toLowerCase()]).first();
  if (contact) {
    const boardIds = await resolveContactBoardRestriction(db, tenant, contact);
    return boardIds === null || boardIds.includes(ticket.board_id);
  }
  // Ticket notifications use the default active location when no contact is set.
  const location = await scoped.table('client_locations')
    .where({ client_id: ticket.client_id, is_default: true, is_active: true })
    .whereRaw('lower(email) = ?', [recipient.toLowerCase()]).first();
  return Boolean(location);
}

/** Mailbox recipients receive the same current document policy as a portal principal. */
export async function authorizedRecipientCommentDocument(db: Knex, tenant: string, ticketId: string, commentId: string, documentId: string, recipient: string, audience?: CommentEmailAudienceDecision) {
  return withTransaction(db, async trx => {
    const scoped = tenantDb(trx, tenant);
    const row = await scoped.table('ticket_comment_attachments').where({ ticket_id: ticketId, comment_id: commentId, document_id: documentId, state: 'attached' }).first();
    if (!row) return null;
    const decision = audience ?? await resolveCommentEmailAudience(trx, tenant, ticketId, commentId, recipient);
    const published = await isPublicAttachmentComment(trx, tenant, commentId, ticketId);
    // An internal note's files are an internal reader's alone; a public comment's follow its audience.
    if (published
      ? !await recipientCanReceiveCommentFiles(trx, tenant, ticketId, recipient, commentId, decision)
      : !decision.internalReader) return null;
    const document = await scoped.table('documents').where({ document_id: documentId }).first();
    if (!document) return null;
    const ticket = await scoped.table('tickets').where({ ticket_id: ticketId }).first();
    const users = await scoped.table('users').whereRaw('lower(email) = ?', [recipient.trim().toLowerCase()]);
    // An existing disabled/restricted account cannot fall through to guest access.
    for (const user of users) {
      if (user.is_inactive || !await canReadTicket(trx, tenant, user.user_id, ticketId) ||
        !await hasPermission({ ...user, tenant }, 'document', 'read', trx)) continue;
      if (user.user_type === 'client' && !document.is_client_visible) continue;
      const [allowed] = await authorizeAndRedactDocuments(trx, tenant, { ...user, clientId: user.user_type === 'client' ? ticket.client_id : undefined }, [document]);
      if (allowed) return allowed;
    }
    // The mailbox grant: an address with no account, or one whose account cannot open the ticket
    // while this message's audience admits it anyway. Never for an internal note, and never for a
    // document the client side may not see.
    if (!published || (users.length && !decision.admitted) || !document.is_client_visible) return null;
    const contact = await scoped.table('contacts').where({ client_id: ticket.client_id }).whereRaw('lower(email) = ?', [recipient.trim().toLowerCase()]).first();
    // The verified mailbox is an explicit recipient grant, not an impersonated account.
    const principal = { tenant, user_id: contact?.contact_name_id || ticket.client_id, user_type: 'client',
      clientId: ticket.client_id, email: recipient, is_inactive: false } as any;
    const [allowed] = await authorizeAndRedactDocuments(trx, tenant, principal, [document], async id => id === documentId);
    return allowed || null;
  });
}

export async function prepareCommentAttachmentEmail(input: {
  db: Knex; tenant: string; ticketId: string; commentId: string; recipient: string;
  maxAttachmentBytes: number; supportsAttachments: boolean; blockedAttachmentExtensions?: string[];
  /** Copies share one rendered link, so their audience cannot be inferred from the To address. */
  hasCopiedRecipients?: boolean;
  download?: (fileId: string) => Promise<{ buffer: Buffer }>;
  signingSecret?: string;
  /** The locale the carrying template renders in, so this prose is in the same language. */
  locale?: SupportedLocale;
}) {
  const { db, tenant, ticketId, commentId } = input;
  // One audience decision for this message, reused by every document below.
  const audience = await resolveCommentEmailAudience(db, tenant, ticketId, commentId, input.recipient);
  const documents = await listAudienceCommentAttachments(db, tenant, ticketId, commentId, { internalReader: audience.internalReader });
  const comment = await tenantDb(db, tenant).table('comments').where({ ticket_id: ticketId, comment_id: commentId })
    .whereRaw('?', [mainStreamCommentSql(db, 'comments')]).first();
  const allowedDocuments = (await Promise.all(documents.map(async document =>
    await authorizedRecipientCommentDocument(db, tenant, ticketId, commentId, document.document_id, input.recipient, audience) ? document : null
  ))).filter((document): document is NonNullable<typeof document> => document !== null);
  const deniedFiles = new Set(documents.filter(document => !allowedDocuments.includes(document)).map(document => document.file_id));
  let note = comment?.note || '';
  if (deniedFiles.size) {
    try {
      const strip = (value: any): any => {
        if (Array.isArray(value)) return value.map(strip).filter(item => item !== null);
        if (!value || typeof value !== 'object') return value;
        const url = value.props?.url || value.href;
        if (typeof url === 'string' && [...deniedFiles].some(id => url.includes(id))) return null;
        return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, strip(child)]));
      };
      note = JSON.stringify(strip(JSON.parse(note)));
    } catch { note = ''; } // Legacy content that cannot be safely filtered is not emailed.
  }
  const formatted = formatBlockNoteContent(note);
  // `resolveCloseEmailResolutions` prints the text of a note that renders no HTML, so a body this
  // path rebuilds keeps that rendering instead of blanking it.
  let html = formatted.html || (formatted.text ? `<p>${escape(formatted.text)}</p>` : '');
  const attachments: EmailAttachment[] = [];
  const links: string[] = [];
  const attachedNames: string[] = [];
  const plainLinks: string[] = [];
  const managed = Boolean(await tenantDb(db, tenant).table('ticket_comment_attachments').where({ comment_id: commentId }).first());
  if (!documents.length) return { html, text: formatted.text, attachments, managed, downloadLinks: [] as string[] };
  if (!audience.internalReader && !await recipientCanReceiveCommentFiles(db, tenant, ticketId, input.recipient, commentId, audience)) {
    return { html, text: formatted.text, attachments, managed: true, downloadLinks: [] as string[] };
  }
  // Reserve room for MIME/base64 expansion, headers and the rendered template.
  const budget = providerAttachmentBudget(input.maxAttachmentBytes);
  let used = 0;
  let downloadBase: string | undefined;
  for (const document of allowedDocuments) {
    const name = document.document_name || 'Attachment';
    let buffer: Buffer | null = null;
    const blockedType = input.blockedAttachmentExtensions?.includes(name.split('.').pop()!.toLowerCase());
    if (!blockedType && input.supportsAttachments && Number(document.file_size) <= budget - used) {
      // Event consumers run outside request/session AsyncLocalStorage. Bind the
      // event tenant explicitly before storage resolves its file record.
      buffer = (await runWithTenant(tenant, () => (input.download || StorageService.downloadFile)(document.file_id))).buffer;
    }
    if (buffer && buffer.length <= budget - used) {
      const image = document.mime_type?.startsWith('image/');
      const cid = image ? `comment-${commentId}-${document.document_id}@alga-psa` : undefined;
      attachments.push({ filename: name, content: buffer, contentType: document.mime_type, ...(cid ? { cid } : {}) });
      used += buffer.length;
      if (!image) attachedNames.push(name);
      if (cid) html = html.replace(new RegExp(`(?:https?://[^"'<> ]+)?/api/documents/view/${document.file_id}`, 'g'), `cid:${cid}`);
    } else {
      // The download token authorizes a mailbox, which may have no account or
      // accounts on both surfaces. Only a verified surface gets a vanity origin.
      const canonicalBaseUrl = () => process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_APP_URL || '';
      downloadBase ??= !input.hasCopiedRecipients && audience.recipientSurface
        ? await getTenantAppBaseUrl(tenant, audience.recipientSurface, { knex: db, canonicalBaseUrl })
        : canonicalBaseUrl();
      if (!/^https?:\/\//.test(downloadBase)) throw new Error('Absolute application URL is required for attachment links');
      const token = signAttachmentLink({ tenant, ticketId, commentId, documentId: document.document_id,
        recipient: input.recipient.trim().toLowerCase(), expiresAt: Date.now() + 60 * 60 * 1000,
      }, input.signingSecret || await attachmentSigningSecret());
      const url = `${downloadBase.replace(/\/$/, '')}/api/ticket-comment-attachments/download?token=${encodeURIComponent(token)}`;
      links.push(`<li><a href="${escape(url)}">${escape(name)}</a></li>`);
      plainLinks.push(`${name}: ${url}`);
      // An oversized inline image should not leave a broken authenticated img in the email.
      html = html.replace(new RegExp(`<img\\b[^>]*${document.file_id}[^>]*>`, 'gi'), `<a href="${escape(url)}">${escape(name)}</a>`);
    }
  }
  const prose = await attachmentEmailProse(input.locale);
  const explanation = prose.providerLimit;
  if (attachedNames.length) html += `<p>${escape(prose.attachedFiles)}</p><ul>${attachedNames.map(name => `<li>${escape(name)}</li>`).join('')}</ul>`;
  if (links.length) html += `<p>${explanation}</p><ul>${links.join('')}</ul>`;
  return { html, text: formatted.text + (links.length ? `\n${explanation}\n${plainLinks.join('\n')}` : ''), attachments, managed: true, downloadLinks: plainLinks };
}

/** sending is deliberately not leased: an unknown provider outcome requires operator reconciliation, not duplicate delivery.
 * The protocol lives in shared/lib/deliveryLedger.ts; this keeps base's ledger and its signature. */
export async function claimCommentEmailDelivery(db: Knex, tenant: string, commentId: string, recipient: string): Promise<boolean> {
  return claimDelivery(db, COMMENT_EMAIL_LEDGER, tenant, { comment_id: commentId, recipient });
}
export async function finishCommentEmailDelivery(db: Knex, tenant: string, commentId: string, recipient: string, state: 'sent' | 'failed' | 'sending', outcome?: { error?: string; errorCode?: string }) {
  await finishDelivery(db, COMMENT_EMAIL_LEDGER, tenant, { comment_id: commentId, recipient }, state, outcome);
}
