import { randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import { NextRequest, NextResponse, after } from 'next/server';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import { TenantEmailService, StaticTemplateProcessor } from '@alga-psa/email';
import { filterPseudoLocales, normalizeLocale, LOCALE_CONFIG, type SupportedLocale } from '@alga-psa/core/i18n/config';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { resolveActivePortalDomain } from '@alga-psa/auth/lib/portalDomainTenant';
import { verifyAttachmentLink } from '@shared/lib/ticketCommentAttachmentToken';
import { attachmentSigningSecret, authorizedRecipientCommentDocument } from '@/lib/notifications/ticketCommentAttachmentEmail';
import { ATTACHMENT_EMAIL_NAMESPACE, ATTACHMENT_EMAIL_PROSE_PREFIX } from '@/lib/notifications/ticketCommentAttachmentProse';
import { issueAttachmentChallenge, redeemAttachmentChallenge } from '@/lib/notifications/ticketCommentAttachmentVerification';
import { resolveDeploymentCapabilities } from '@/lib/deployment/deploymentProfile';
import { resolveRequestHost } from '@/lib/deployment/requestHost';

const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const cookieName = 'attachment-verification';

/** What the visitor's browser asks for, if we ship it. Pseudo-locales are QA-only and never served. */
function browserLocale(request: NextRequest): SupportedLocale | null {
  for (const part of (request.headers.get('accept-language') || '').split(',')) {
    const locale = normalizeLocale(part.split(';')[0]);
    if (locale && filterPseudoLocales([locale]).length) return locale;
  }
  return null;
}

/**
 * The page and the code email speak the visitor's own language: what their browser asks for, then
 * the tenant's default, then the system default. Nothing in that chain depends on who the message
 * was addressed to, so the page a stranger reads is identical to the recipient's — the whole point
 * of this flow's refusals. Copy comes from the shipped locale packs (`features/tickets`).
 */
type PageCopy = { locale: SupportedLocale; t: (key: string, vars?: Record<string, unknown>) => string };
async function pageCopy(request: NextRequest, knex?: Knex, tenant?: string): Promise<PageCopy> {
  let locale = browserLocale(request);
  if (!locale && knex && tenant) {
    try {
      const settings = await tenantDb(knex, tenant).table('tenant_settings').first();
      locale = normalizeLocale(settings?.settings?.clientPortal?.defaultLocale)
        ?? normalizeLocale(settings?.settings?.defaultLocale);
    } catch {
      // Unreadable settings are not a reason to refuse the download; fall through to the default.
    }
  }
  const resolved = locale ?? (LOCALE_CONFIG.defaultLocale as SupportedLocale);
  const { t } = await getServerTranslation(resolved, ATTACHMENT_EMAIL_NAMESPACE);
  return {
    locale: resolved,
    t: (key, vars) => String(t(`${ATTACHMENT_EMAIL_PROSE_PREFIX}.download.${key}`, vars ?? {})),
  };
}

/**
 * The link is bound to the message, not to one mailbox: anyone the message's current audience
 * admits may verify their own address here (the `To`, a Cc'd person, a watcher). The address field
 * is carried through both steps, and an address outside the audience is answered exactly as one
 * inside it, so a Bcc recipient is never disclosed.
 */
function verificationPage(copy: PageCopy, token: string, code = false, message = '', email = '') {
  const title = escape(copy.t('title'));
  return new NextResponse(`<!doctype html><html lang="${escape(copy.locale)}"><head><meta name="viewport" content="width=device-width"><title>${title}</title></head><body><main><h1>${title}</h1><p>${escape(message || copy.t(code ? 'codeIntro' : 'verifyIntro'))}</p><form method="post"><input type="hidden" name="token" value="${escape(token)}">${email ? `<input type="hidden" name="email" value="${escape(email)}">` : ''}<input type="hidden" name="action" value="${code ? 'verify' : 'send'}">${code ? `<label for="attachment-code">${escape(copy.t('codeLabel'))}</label><input id="attachment-code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>` : `<label for="attachment-email">${escape(copy.t('emailLabel'))}</label><input id="attachment-email" name="email" type="email" autocomplete="email">`}<button id="attachment-verify-submit" type="submit">${escape(copy.t(code ? 'submit' : 'sendCode'))}</button></form></main></body></html>`, { headers: { ...headers, 'Referrer-Policy': 'same-origin', 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" } });
}
const denied = (copy: PageCopy) => new NextResponse(copy.t('unavailable'), { status: 403, headers });
async function download(document: any, tenant: string) {
  const file = await runWithTenant(tenant, () => StorageService.downloadFile(document.file_id));
  return new NextResponse(new Uint8Array(file.buffer), { headers: { ...headers,
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(document.document_name)}`,
  } });
}

/** A lone `scheme://authority` on HTTP(S), or null. Repeated headers arrive comma-joined and fail. */
function httpOrigin(value: string): URL | null {
  if (!/^https?:\/\/[^\s,/\\?#@]+$/i.test(value) || !URL.canParse(value)) return null;
  return new URL(value);
}

/**
 * The browser's `Origin`, when it names the same host and port the request was addressed to. Behind
 * a proxy `request.nextUrl` is the internal address, so it is no use here. This alone allows
 * nothing: a caller controls both headers, and `isTenantOrigin` must still accept the result.
 */
function sameSiteOrigin(request: NextRequest): URL | null {
  const origin = httpOrigin(request.headers.get('origin') || '');
  if (!origin) return null;
  const { hostHeader } = resolveRequestHost(request, resolveDeploymentCapabilities());
  // Read under the origin's scheme, so an omitted port and the default port compare equal.
  return httpOrigin(`${origin.protocol}//${hostHeader}`)?.host === origin.host ? origin : null;
}

/** The configured Alga origin, or HTTPS on exactly the registered host of one of this tenant's active domains. */
async function isTenantOrigin(origin: URL, tenant: string): Promise<boolean> {
  const configured = process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_APP_URL || '';
  if (URL.canParse(configured) && new URL(configured).origin === origin.origin) return true;
  // The lookup also matches with the port stripped and by platform canonical host, so the record
  // it finds has to be compared with the whole origin again.
  return Boolean(await resolveActivePortalDomain(origin.host,
    record => record.tenant === tenant && origin.origin === `https://${record.domain}`));
}

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token') || '';
  const claims = verifyAttachmentLink(token, await attachmentSigningSecret());
  if (!claims) return denied(await pageCopy(request));
  const { knex } = await createTenantKnex(claims.tenant);
  const copy = await pageCopy(request, knex, claims.tenant);
  const user = await getCurrentUser();
  if (!user) return verificationPage(copy, token);
  if (user.tenant !== claims.tenant) return denied(copy);
  // The session's own address is checked against this message's audience, not against the one
  // mailbox the link was addressed to.
  const document = await authorizedRecipientCommentDocument(knex, claims.tenant, claims.ticketId, claims.commentId,
    claims.documentId, user.email?.trim().toLowerCase() || '');
  return document?.file_id ? download(document, claims.tenant) : denied(copy);
}
export async function POST(request: NextRequest) {
  // Prevent cross-origin code requests; token and HttpOnly browser nonce protect redemption.
  const origin = sameSiteOrigin(request);
  if (!origin) return denied(await pageCopy(request));
  const form = await request.formData();
  const token = String(form.get('token') || '');
  const secret = await attachmentSigningSecret();
  const claims = verifyAttachmentLink(token, secret);
  if (!claims || !await isTenantOrigin(origin, claims.tenant)) return denied(await pageCopy(request));
  const { knex } = await createTenantKnex(claims.tenant);
  const copy = await pageCopy(request, knex, claims.tenant);
  const entered = String(form.get('email') || '').trim().toLowerCase();
  const address = entered || claims.recipient;
  const currentDocument = () => authorizedRecipientCommentDocument(knex, claims.tenant, claims.ticketId, claims.commentId, claims.documentId, address);
  const authorized = Boolean(await currentDocument());
  // An address someone typed is never confirmed or denied: both answers are the code page. The
  // link's own recipient is already in the token, so refusing it discloses nothing new.
  if (!authorized && !entered) return denied(copy);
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
          const text = copy.t('codeEmailBody', { code });
          const ticket = await tenantDb(knex, claims.tenant).table('tickets')
            .where({ ticket_id: claims.ticketId }).first('board_id');
          const result = await TenantEmailService.getInstance(claims.tenant).sendEmail({
            mailClass: 'ticket',
            boardId: ticket?.board_id,
            tenantId: claims.tenant, to: address,
            templateProcessor: new StaticTemplateProcessor(copy.t('codeEmailSubject'), `<p>${escape(text)}</p>`, text),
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
    const response = verificationPage(copy, token, true, '', entered);
    response.cookies.set(cookieName, browser, { httpOnly: true, secure: origin.protocol === 'https:', sameSite: 'strict', maxAge: 600, path: '/api/ticket-comment-attachments/download' });
    return response;
  }
  if (!authorized || form.get('action') !== 'verify' ||
    !await redeemAttachmentChallenge(knex, claims, token, secret, request.cookies.get(cookieName)?.value || '', String(form.get('code') || ''), Date.now(), address)) return denied(copy);
  const document = await currentDocument();
  return document?.file_id ? download(document, claims.tenant) : denied(copy);
}
