import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse, after } from 'next/server';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import { TenantEmailService, StaticTemplateProcessor } from '@alga-psa/email';
import { verifyAttachmentLink } from '@shared/lib/ticketCommentAttachmentToken';
import { attachmentSigningSecret, authorizedRecipientCommentDocument } from '@/lib/notifications/ticketCommentAttachmentEmail';
import { issueAttachmentChallenge, redeemAttachmentChallenge } from '@/lib/notifications/ticketCommentAttachmentVerification';

const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const cookieName = 'attachment-verification';
/**
 * The link is bound to the message, not to one mailbox: anyone the message's current audience
 * admits may verify their own address here (the `To`, a Cc'd person, a watcher). The address field
 * is carried through both steps, and an address outside the audience is answered exactly as one
 * inside it, so a Bcc recipient is never disclosed.
 */
function verificationPage(token: string, code = false, message = '', email = '') {
  return new NextResponse(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Download attachment</title></head><body><main><h1>Download attachment</h1><p>${escape(message || (code ? 'Enter the six-digit code sent to the email address that received the attachment link. If no code arrives within a minute, open the link from your email again to request another.' : 'Verify your email to download this attachment. A portal account is not required.'))}</p><form method="post"><input type="hidden" name="token" value="${escape(token)}">${email ? `<input type="hidden" name="email" value="${escape(email)}">` : ''}<input type="hidden" name="action" value="${code ? 'verify' : 'send'}">${code ? '<label for="attachment-code">Email code</label><input id="attachment-code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>' : '<label for="attachment-email">Email address</label><input id="attachment-email" name="email" type="email" autocomplete="email">'}<button id="attachment-verify-submit" type="submit">${code ? 'Download' : 'Send verification code'}</button></form></main></body></html>`, { headers: { ...headers, 'Referrer-Policy': 'same-origin', 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" } });
}
const denied = () => new NextResponse('Attachment link is invalid, expired, or no longer available.', { status: 403, headers });
async function download(document: any, tenant: string) {
  const file = await runWithTenant(tenant, () => StorageService.downloadFile(document.file_id));
  return new NextResponse(new Uint8Array(file.buffer), { headers: { ...headers,
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(document.document_name)}`,
  } });
}
export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token') || '';
  const claims = verifyAttachmentLink(token, await attachmentSigningSecret());
  if (!claims) return denied();
  const user = await getCurrentUser();
  if (!user) return verificationPage(token);
  if (user.tenant !== claims.tenant) return denied();
  const { knex } = await createTenantKnex(claims.tenant);
  // The session's own address is checked against this message's audience, not against the one
  // mailbox the link was addressed to.
  const document = await authorizedRecipientCommentDocument(knex, claims.tenant, claims.ticketId, claims.commentId,
    claims.documentId, user.email?.trim().toLowerCase() || '');
  return document?.file_id ? download(document, claims.tenant) : denied();
}
export async function POST(request: NextRequest) {
  // Prevent cross-origin code requests; token and HttpOnly browser nonce protect redemption.
  const origin = request.headers.get('origin');
  if (origin && origin !== request.nextUrl.origin) return denied();
  const form = await request.formData();
  const token = String(form.get('token') || '');
  const secret = await attachmentSigningSecret();
  const claims = verifyAttachmentLink(token, secret);
  if (!claims) return denied();
  const { knex } = await createTenantKnex(claims.tenant);
  const entered = String(form.get('email') || '').trim().toLowerCase();
  const address = entered || claims.recipient;
  const currentDocument = () => authorizedRecipientCommentDocument(knex, claims.tenant, claims.ticketId, claims.commentId, claims.documentId, address);
  const authorized = Boolean(await currentDocument());
  // An address someone typed is never confirmed or denied: both answers are the code page. The
  // link's own recipient is already in the token, so refusing it discloses nothing new.
  if (!authorized && !entered) return denied();
  if (form.get('action') === 'send') {
    // Every address is answered with the same code page and the very same browser cookie, in the
    // audience or not, code sent or not. A status, a message, a missing cookie — or a cookie value
    // that changes for one of them and not the other — answers "is this address on the message?",
    // which is what a Bcc recipient must never have disclosed. So this browser's nonce is minted
    // once, bound to whatever code is issued, and handed back untouched: only an address the
    // audience admits is sent a code, and a stranger's address typed into the form neither rotates
    // the nonce nor invalidates a code the recipient is about to enter.
    const browser = request.cookies.get(cookieName)?.value || randomBytes(32).toString('base64url');
    const issueCode = async () => {
      try {
        await issueAttachmentChallenge(knex, claims, token, secret, async code => {
          const text = `Your attachment download code is ${code}. It expires in ten minutes. If you did not request it, ignore this email.`;
          const ticket = await tenantDb(knex, claims.tenant).table('tickets')
            .where({ ticket_id: claims.ticketId }).first('board_id');
          const result = await TenantEmailService.getInstance(claims.tenant).sendEmail({
            mailClass: 'ticket',
            boardId: ticket?.board_id,
            tenantId: claims.tenant, to: address,
            templateProcessor: new StaticTemplateProcessor('Your attachment download code', `<p>${text}</p>`, text),
          });
          if (!result.success || result.queued) throw new Error('Verification email could not be sent.');
        }, Date.now(), address, browser);
      } catch {
        // Throttled, or the code email failed: the answer still says nothing about the address. The
        // code page says a code that does not arrive within the minute can be requested again,
        // which is the only signal a throttled recipient can be given without naming the address.
      }
    };
    // Issuing and emailing a code is work only an admitted address causes, so it happens after this
    // response: how long the answer took must not reveal what its status, body and cookie refuse
    // to. Outside a request scope — a handler called directly rather than served — `after` throws,
    // and the work is awaited instead.
    if (authorized) {
      try {
        after(issueCode);
      } catch {
        await issueCode();
      }
    }
    const response = verificationPage(token, true, '', entered);
    response.cookies.set(cookieName, browser, { httpOnly: true, secure: request.nextUrl.protocol === 'https:', sameSite: 'strict', maxAge: 600, path: '/api/ticket-comment-attachments/download' });
    return response;
  }
  if (!authorized || form.get('action') !== 'verify' ||
    !await redeemAttachmentChallenge(knex, claims, token, secret, request.cookies.get(cookieName)?.value || '', String(form.get('code') || ''), Date.now(), address)) return denied();
  const document = await currentDocument();
  return document?.file_id ? download(document, claims.tenant) : denied();
}
