import { randomUUID } from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import {
  DEFAULT_FEE_RATES, DEFAULT_MERCHANT, HOSTED_TERMS,
  type AlgaPayEmulatorCore, type HostedOnboarding, type OnboardingRecord,
} from './core';

const routePath = '/approve/:token';
const recoveryPath = '/sandbox/recovery/:token';
const consolePath = '/sandbox/merchant/:token';
const uuid = /^[0-9a-f-]{36}$/;
const recovery = 'Return to Billing → Payments in the original AlgaPSA tab and start a new approval or resume verification.';

function escapeHtml(value: string): string {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return value.replace(/[&<>"']/g, (character) => entities[character]);
}

function page(res: Response, title: string, progress: string, content: string, status = 200): void {
  res.status(status).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · AlgaPay sandbox</title><style>
:root{color-scheme:light dark;font:100%/1.55 system-ui,sans-serif}
body{margin:0;background:Canvas;color:CanvasText}
main{box-sizing:border-box;max-width:42rem;margin:5vh auto;padding:clamp(1rem,4vw,2.5rem);border:1px solid GrayText;border-radius:1rem}
header{font-weight:650}h1{font-size:clamp(1.7rem,5vw,2.4rem);line-height:1.15;margin:.4rem 0 1rem}
ol{display:flex;flex-wrap:wrap;gap:.5rem 2rem;padding-left:1.4rem}li[aria-current]{font-weight:700}
form,p,fieldset{margin:1rem 0}fieldset{padding:1rem}label{display:block;margin:.5rem 0}
input,button,a{font:inherit}input:not([type=checkbox]){box-sizing:border-box;width:100%;padding:.6rem}
button,.action{box-sizing:border-box;display:inline-block;padding:.55rem .9rem;border:1px solid ButtonText;border-radius:.45rem;background:ButtonFace;color:ButtonText;cursor:pointer}
:focus-visible{outline:3px solid Highlight;outline-offset:3px}[role=alert]{font-weight:bold}
@media(max-width:44rem){main{margin:.75rem}}
</style></head><body><main><header>AlgaPay sandbox</header>
${progress ? `<nav aria-label="Onboarding progress"><ol>${['Account', 'Business', 'Approval', 'Verification'].map(step => `<li${step === progress ? ' aria-current="step"' : ''}>${step}</li>`).join('')}</ol></nav>` : ''}
<h1>${title}</h1>${content}</main></body></html>`);
}

function browserCookie(req: Request, cookieName: string): string | undefined {
  const value = req.headers.cookie?.split(';').map(part => part.trim())
    .find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  return value && uuid.test(value) ? value : undefined;
}

function form(browser: string, action: string, label: string, fields = ''): string {
  return `<form method="post"><input type="hidden" name="browser" value="${browser}">
    <input type="hidden" name="action" value="${action}">${fields}
    <button id="sandbox-${action}" type="submit">${label}</button></form>`;
}

function returnToPsa(): string {
  return '<p>Return to the original AlgaPSA tab, open Billing → Payments, and select <strong>Check status</strong>. '
    + 'If that action is no longer available, select <strong>Refresh status</strong>.</p>';
}

function render(
  res: Response, path: string, browser: string, hosted: HostedOnboarding, provider: boolean,
  error?: 'business' | 'consent' | 'provider' | 'review', businessInput = hosted.draftMerchant?.display_name ?? '',
  providerSession?: string,
): void {
  if (hosted.consent) {
    if (provider && providerSession) {
      const session = `<input type="hidden" name="providerSession" value="${providerSession}">`;
      page(res, 'Verify with the sandbox provider', 'Verification',
        `<p><strong>${escapeHtml(hosted.merchant!.display_name)}</strong></p>`
        + '<p>A payment provider may request business, ownership, identity and settlement details. This simulation uses test outcomes and asks for no documents or bank information.</p>'
        + form(browser, 'provider-ready', 'Complete sandbox verification', session)
        + form(browser, 'provider-review', 'Simulate pending review', session)
        + form(browser, 'provider-restricted', 'Simulate a restriction', session)
        + `<p><a id="sandbox-provider-back" href="${path}">Return to AlgaPay status</a></p>`
        + returnToPsa());
      return;
    }
    const status = {
      required: ['Verification required', 'Access is approved. Complete provider verification to enable payments.'],
      review: ['Verification under review', 'The sandbox provider is reviewing the submission. Recheck status after the review.'],
      restricted: ['Resolve a verification restriction', 'Open provider verification to resolve the outstanding restriction.'],
      ready: ['Ready to collect sandbox payments', 'Enabled methods are card and ACH debit.'],
    }[hosted.verification];
    const needsProvider = hosted.verification === 'required' || hosted.verification === 'restricted';
    page(res, status[0], 'Verification',
      `<p role="status"><strong>${escapeHtml(hosted.merchant!.display_name)}</strong> — ${status[1]}</p>`
      + (error === 'provider' || provider && needsProvider
        ? '<p role="alert">This provider session is unavailable. Return to Billing → Payments to resume verification.</p>' : '')
      + (needsProvider
        ? `<a id="sandbox-provider" class="action" href="${path}?provider=1">Continue to sandbox provider</a>`
        : `<a id="sandbox-recheck" class="action" href="${path}">Check status</a>`)
      + returnToPsa(), error === 'provider' ? 409 : 200);
    return;
  }

  const cancel = form(browser, 'cancel', 'Cancel setup');
  const requesting = '<p>Requesting installation <strong>AlgaPSA Sandbox</strong></p>';
  if (!hosted.identity) {
    page(res, 'Set up AlgaPay', 'Account', requesting
      + '<p>Use a demo account to connect a business to Billing → Payments. Use fictional business information throughout this sandbox.</p>'
      + form(browser, 'create-account', 'Create sandbox account')
      + form(browser, 'sign-in', 'Sign in with the existing demo account') + cancel);
    return;
  }
  if (!hosted.identityVerified) {
    page(res, 'Verify your sandbox account', 'Account',
      '<p>The sandbox simulates identity verification without sending email or collecting credentials.</p>'
      + form(browser, 'verify-identity', 'Verify demo account')
      + form(browser, 'switch-account', 'Switch account') + cancel);
    return;
  }
  if (!hosted.merchant) {
    const invalid = error === 'business';
    const fields = hosted.identity === 'existing'
      ? `<p>Confirm the business associated with the existing demo account.</p><p><strong>${escapeHtml(DEFAULT_MERCHANT.display_name)}</strong></p>`
      : `<label for="sandbox-business-name">Demo business name</label>
         <input id="sandbox-business-name" name="business" maxlength="100" value="${escapeHtml(businessInput)}"
           ${invalid ? 'aria-invalid="true" aria-describedby="business-error" autofocus' : ''}>
         ${invalid ? '<p id="business-error" role="alert">Enter a demo business name between 1 and 100 characters.</p>' : ''}`;
    page(res, 'Confirm the business', 'Business',
      form(browser, 'confirm-business', 'Continue to review', fields)
      + form(browser, 'switch-account', 'Switch account') + cancel, invalid ? 422 : 200);
    return;
  }

  const invalid = error === 'consent';
  const currency = DEFAULT_MERCHANT.supported_currencies[0];
  const locale = res.req.acceptsLanguages().find(language => {
    try {
      return Intl.NumberFormat.supportedLocalesOf(language).length > 0;
    } catch {
      // Accept-Language can include wildcards and malformed tags.
      return false;
    }
  });
  const fees = new Intl.NumberFormat(locale, { style: 'currency', currency });
  const money = (minor: number) => fees.format(minor / 100);
  page(res, 'Review and authorize', 'Approval',
    requesting + `<p>Business <strong>${escapeHtml(hosted.merchant.display_name)}</strong></p>
    ${error === 'review' ? '<p role="alert">The business selection changed. Review it again before approving.</p>' : ''}
    <h2>Permissions and sharing</h2><p>Allow AlgaPSA to manage the connection, send minimum invoice summaries and payment requests,
    and access payment, payout, delivery and refund information. Invoice PDF sharing is optional.</p>
    <h2>Sandbox processing fees</h2>
    <p>Card ${DEFAULT_FEE_RATES.card_percentage_basis_points / 100}% + ${money(DEFAULT_FEE_RATES.card_fixed_amount)}. ACH debit ${money(DEFAULT_FEE_RATES.ach_flat_amount)}.
    Returns ${money(DEFAULT_FEE_RATES.return_fee)}. Disputes ${money(DEFAULT_FEE_RATES.dispute_fee)}. Amounts in ${currency}.</p>
    <h2>Sandbox terms</h2><p>Version ${HOSTED_TERMS.version}. Use this connection for simulated payments only.</p>`
    + form(browser, 'approve', 'Approve AlgaPay access', `<input type="hidden" name="merchant" value="${escapeHtml(hosted.merchant.merchant_id)}">
      <input type="hidden" name="review" value="${hosted.reviewId}"><fieldset><legend>Consent</legend>
      <label><input type="checkbox" id="sandbox-share" name="sharePdf" value="yes"${hosted.sharePdfIntent ? ' checked' : ''}> Allow invoice PDF sharing</label>
      <label><input type="checkbox" id="sandbox-terms" name="terms" value="${HOSTED_TERMS.version}"
        ${invalid ? 'aria-invalid="true" aria-describedby="terms-error" autofocus' : ''}> Accept sandbox terms</label>
      ${invalid ? '<p id="terms-error" role="alert">Accept the sandbox terms to approve access.</p>' : ''}
      </fieldset>`)
    + form(browser, 'change-business', 'Change business') + form(browser, 'switch-account', 'Switch account') + cancel,
    invalid || error === 'review' ? 422 : 200);
}

function clearReview(hosted: HostedOnboarding): void {
  hosted.merchant = null;
  delete hosted.reviewId;
  delete hosted.sharePdfIntent;
}

function matchesReview(hosted: HostedOnboarding, body: Record<string, unknown>): boolean {
  return !!hosted.reviewId && body.review === hosted.reviewId && body.merchant === hosted.merchant?.merchant_id;
}

function apply(
  core: AlgaPayEmulatorCore, record: OnboardingRecord, browser: string, body: Record<string, unknown>,
): 'business' | 'consent' | 'provider' | 'review' | undefined {
  const hosted = record.hosted!;
  if (hosted.consent) {
    const result = { 'provider-ready': 'ready', 'provider-review': 'review', 'provider-restricted': 'restricted' } as const;
    const action = body.action;
    if (action === 'provider-ready' || action === 'provider-review' || action === 'provider-restricted') {
      if (!core.submitHostedProvider(record, browser, body.providerSession, result[action])) return 'provider';
    }
    return;
  }
  switch (body.action) {
    case 'cancel':
      core.abandonOnboarding({ onboardingId: record.onboarding_id });
      break;
    case 'create-account':
    case 'sign-in':
      if (!hosted.identity) {
        hosted.browser = browser;
        hosted.identity = body.action === 'create-account' ? 'new' : 'existing';
      }
      break;
    case 'switch-account':
      hosted.identity = null;
      hosted.identityVerified = false;
      delete hosted.draftMerchant;
      clearReview(hosted);
      break;
    case 'verify-identity':
      if (hosted.identity) hosted.identityVerified = true;
      break;
    case 'change-business':
      clearReview(hosted);
      break;
    case 'confirm-business': {
      if (!hosted.identityVerified || hosted.merchant) break;
      const name = hosted.identity === 'existing' ? DEFAULT_MERCHANT.display_name
        : typeof body.business === 'string' ? body.business.trim() : '';
      if (!name || name.length > 100) return 'business';
      core.selectHostedMerchant(record, name);
      hosted.reviewId = randomUUID();
      break;
    }
    case 'approve':
      if (hosted.merchant) {
        if (!matchesReview(hosted, body)) return 'review';
        if (body.terms !== HOSTED_TERMS.version) return 'consent';
        core.approveHostedOnboarding(record, body.sharePdf === 'yes');
      }
  }
}

export function wireHostedOnboarding(router: Router, core: AlgaPayEmulatorCore): void {
  const configured = process.env.ALGASIM_ALGAPAY_HOSTED_ORIGIN;
  if (!configured) return;
  const origin = new URL(configured);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
    || !['http:', 'https:'].includes(origin.protocol) || origin.href !== origin.origin + '/') {
    throw new Error('ALGASIM_ALGAPAY_HOSTED_ORIGIN must be a loopback HTTP or HTTPS origin.');
  }
  core.hostedApprovalOrigin = origin.origin;

  function handle(req: Request, res: Response): void {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    const token = String(req.params.token);
    const isConsole = req.path.startsWith('/sandbox/merchant/');
    const isRecoverySession = req.path.startsWith('/sandbox/recovery/');
    const path = (isConsole ? '/sandbox/merchant/' : isRecoverySession ? '/sandbox/recovery/' : '/approve/') + token;
    const record = core.environment !== 'sandbox' ? undefined : isRecoverySession
      ? core.onboardings.get(token)
      : uuid.test(token) ? [...core.onboardings.values()].find(item => isConsole
        ? item.hosted?.consoleKey === token && item.hosted.consent
        : (item.hosted || item.recovery) && item.approval_url === origin.origin + path) : undefined;
    const source = record?.recovery ? core.hostedRecoverySource(record) : record;
    const hosted = source?.hosted;
    const cookieName = 'algapay_sandbox_' + record?.onboarding_id;
    const cookie = browserCookie(req, cookieName);
    if (!record || !source || !hosted || (isRecoverySession && !record.recovery) ||
      (!record.recovery && hosted.browser && hosted.browser !== cookie)
      || (!isConsole && !isRecoverySession && record.status === 'exchanged')
      || record.status === 'abandoned'
      || (record.status !== 'pending_approval' && !hosted.consent)
      || (record.status !== 'exchanged' && core.now().getTime() >= Date.parse(record.expires_at))) {
      page(res, 'This approval is unavailable', '', `<p>${recovery}</p>`, 410);
      return;
    }

    const connection = hosted.connectionId ? core.scopes.get(hosted.connectionId)?.connection : undefined;
    if (connection?.status === 'revoked') {
      page(res, 'This connection is disconnected', '', `<p>${recovery}</p>`, 410);
      return;
    }
    const statusPath = '/sandbox/merchant/' + hosted.consoleKey;
    if (hosted.consent && !record.recovery && !isConsole && req.method === 'GET') {
      res.redirect(303, statusPath);
      return;
    }
    if (record.recovery) {
      if (!isRecoverySession) {
        const sessionPath = '/sandbox/recovery/' + record.onboarding_id + '?provider=1';
        if (req.method === 'GET' && record.status === 'pending_approval' &&
          (hosted.verification === 'required' || hosted.verification === 'restricted')) {
          const browser = randomUUID();
          record.recovery.browser = browser;
          record.status = 'approved';
          core.startHostedProvider(source, browser);
          res.cookie(cookieName, browser, {
            path: '/', sameSite: 'lax', httpOnly: true, secure: origin.protocol === 'https:',
          });
          res.redirect(303, sessionPath);
        } else if (req.method === 'GET' && cookie && record.recovery.browser === cookie && record.status === 'approved') {
          res.redirect(303, sessionPath);
        } else {
          page(res, 'This recovery link is unavailable', '', `<p>${recovery}</p>`, 410);
        }
        return;
      }
      if (!cookie || record.recovery.browser !== cookie) {
        page(res, 'This recovery session is unavailable', '', `<p>${recovery}</p>`, 410);
        return;
      }
    }
    if (req.method === 'POST' && (!cookie || req.body?.browser !== cookie)) {
      page(res, 'Reopen this approval', '', '<p>Reload the approval page in the original browser and try again.</p>', 403);
      return;
    }
    if (!hosted.consent && req.method === 'POST' && req.body?.action === 'approve' && matchesReview(hosted, req.body)) {
      hosted.sharePdfIntent = req.body.sharePdf === 'yes';
    }
    if (!hosted.consent && hosted.merchant && (req.method === 'GET' || req.body?.action === 'approve')
      && (core.consumeOperationFault('hosted-review') || core.consumeOperationFault('hosted-pricing')
        || core.consumeOperationFault('hosted-terms'))) {
      page(res, 'Review is temporarily unavailable', 'Approval',
        `<p role="alert">AlgaPay could not load the terms or pricing. Your business selection is saved.</p>
        <a id="sandbox-review-retry" class="action" href="${path}">Retry review</a>`
        + form(cookie!, 'cancel', 'Cancel setup'), 503);
      return;
    }

    if (req.method === 'POST') {
      const error = apply(core, source, cookie!, req.body);
      if (error) {
        render(res, path, cookie!, hosted, false, error,
          typeof req.body.business === 'string' ? req.body.business.slice(0, 100) : '');
      } else {
        // Leave the single-use approval URL before Billing can consume it.
        res.redirect(303, hosted.consent && !record.recovery ? statusPath : path);
      }
      return;
    }
    const browser = cookie ?? randomUUID();
    if (!cookie) res.cookie(cookieName, browser, {
      path: '/', sameSite: 'lax', httpOnly: true, secure: origin.protocol === 'https:',
    });
    const provider = !!hosted.consent && req.query.provider === '1';
    const now = core.now().getTime();
    let session = hosted.providerSession;
    if (provider && (!session || session.expiresAt <= now || (isRecoverySession && session.owner !== browser))) {
      core.startHostedProvider(source, browser);
      session = hosted.providerSession;
    }
    render(res, path, browser, hosted, provider, undefined, undefined,
      session?.owner === browser && session.expiresAt > now ? session.id : undefined);
  }

  router.get([routePath, consolePath, recoveryPath], handle);
  router.post([routePath, consolePath, recoveryPath], express.urlencoded({ extended: false, limit: '4kb' }), handle);
}
