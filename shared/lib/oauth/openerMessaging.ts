/**
 * Shared opener messaging for popup OAuth callbacks (mechanism B).
 *
 * The callback page tells the window that opened it only whether the flow
 * succeeded. Credentials (access/refresh tokens, authorization codes, raw
 * state) are persisted server-side and must never reach the browser opener.
 * The message is posted to the callback page's own origin (never "*"), and the
 * receiver must verify both the origin and that the message came from the popup
 * it opened.
 */

export const OAUTH_CALLBACK_MESSAGE_TYPE = 'oauth-callback';

/**
 * Status-only payload. The `never` members make it a compile-time error to put
 * credential material on the message; `buildOpenerStatusMessage` also drops
 * every non-allow-listed key at runtime.
 */
export interface OAuthOpenerStatusMessage {
  type: typeof OAUTH_CALLBACK_MESSAGE_TYPE;
  provider: string;
  resource?: string;
  success: boolean;
  /** Provider/record id the flow completed for (an id, not a credential). */
  providerId?: string;
  error?: string;
  errorDescription?: string;
  accessToken?: never;
  refreshToken?: never;
  code?: never;
  state?: never;
  data?: never;
}

const ALLOWED_KEYS = [
  'type',
  'provider',
  'resource',
  'success',
  'providerId',
  'error',
  'errorDescription',
] as const;

export type OAuthOpenerStatusInput = Omit<
  OAuthOpenerStatusMessage,
  'type' | 'accessToken' | 'refreshToken' | 'code' | 'state' | 'data'
>;

/** Build the message from an allow-list; anything else is dropped. */
export function buildOpenerStatusMessage(input: OAuthOpenerStatusInput): OAuthOpenerStatusMessage {
  const source = { ...input, type: OAUTH_CALLBACK_MESSAGE_TYPE } as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ALLOWED_KEYS) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out as unknown as OAuthOpenerStatusMessage;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * Render the callback page. The payload is embedded base64-encoded and posted
 * to `window.location.origin` — the origin this page was served from, which is
 * also the only origin the receiver accepts.
 */
export function renderOpenerCallbackPage(input: {
  title: string;
  message: OAuthOpenerStatusInput;
}): string {
  const payload = buildOpenerStatusMessage(input.message);
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64');
  const title = escapeHtml(input.title);
  const heading = `${title} ${payload.success ? 'Success' : 'Error'}`;
  // Shown for a page that has no form to report to. Callers pass text safe to display.
  const reason =
    !payload.success && payload.errorDescription
      ? `\n        <p class="err">${escapeHtml(payload.errorDescription)}</p>`
      : '';
  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif; padding: 24px; }
      .container { max-width: 640px; margin: 0 auto; }
      .status { margin-top: 12px; color: #444; }
      .ok { color: #0a7f2e; }
      .err { color: #b00020; }
      button { margin-top: 12px; }
    </style>
  </head>
  <body>
    <div class="container">
      <h3>${heading}</h3>
      <div id="status" class="status">Completing sign-in…</div>
      <div id="details-wrap" style="display:none">
        <p class="${payload.success ? 'ok' : 'err'}">${payload.success ? 'Authorized successfully.' : 'Authorization failed.'}</p>${reason}
        <button onclick="window.close()">Close window</button>
      </div>
    </div>
    <script>
      (function(){
        try {
          var payload = JSON.parse(atob('${encoded}'));
          var target = window.opener || window.parent;
          if (target && target !== window) {
            target.postMessage(payload, window.location.origin);
          }
        } catch (e) { /* ignore */ }
        try { window.close(); } catch (_) {}
        setTimeout(function(){
          if (!window.closed) {
            document.getElementById('status').textContent = 'You can close this window.';
            document.getElementById('details-wrap').style.display = 'block';
          }
        }, 100);
      })();
    </script>
    <noscript><div class="status">JavaScript is required to complete sign-in. Please close this window.</div></noscript>
  </body>
</html>`;
}

/**
 * Receiver predicate: accept a message only when it came from the expected
 * origin AND from the popup window this page opened, and it is the callback
 * message for the expected provider/resource.
 */
export function isTrustedOpenerMessage(
  event: { origin: string; source: unknown; data: unknown },
  expected: { origin: string; popup: unknown; provider: string; resource?: string }
): boolean {
  if (!expected.popup || event.source !== expected.popup) return false;
  if (event.origin !== expected.origin) return false;
  const data = event.data as Partial<OAuthOpenerStatusMessage> | null | undefined;
  if (!data || typeof data !== 'object') return false;
  if (data.type !== OAUTH_CALLBACK_MESSAGE_TYPE || data.provider !== expected.provider) return false;
  if (expected.resource !== undefined && data.resource !== expected.resource) return false;
  return true;
}
