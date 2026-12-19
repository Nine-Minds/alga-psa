import { createHmac, timingSafeEqual } from 'node:crypto';

export interface ZoomEvent {
  event: string;
  event_ts?: number;
  payload: {
    account_id?: string;
    plainToken?: string;
    object?: Record<string, unknown>;
  };
}

export interface ZoomRouteDeps {
  resolveTenantSlug(slug: string): Promise<string | null>;
  // Verified and unverified requests must draw on separate limits.
  checkRateLimit(tenantId: string, verified: boolean): Promise<{ allowed: boolean; retryAfterMs?: number }>;
  secret(tenantId: string): Promise<string | null | undefined>;
  activeAccount(tenantId: string): Promise<string | null>;
  enqueue(tenantId: string, event: ZoomEvent): Promise<void>;
}

function hmac(secret: string, text: string) {
  return createHmac('sha256', secret).update(text).digest('hex');
}

export function verifyZoomSignature(secret: string, headers: Headers, body: string): boolean {
  const timestamp = headers.get('x-zm-request-timestamp');
  const signature = headers.get('x-zm-signature');
  if (!timestamp || !/^\d+$/.test(timestamp) || !signature) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  const expected = Buffer.from('v0=' + hmac(secret, `v0:${timestamp}:${body}`));
  const received = Buffer.from(signature);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export async function handleZoomWebhook(request: Request, slug: string, deps: ZoomRouteDeps) {
  const tenantId = await deps.resolveTenantSlug(slug);
  if (!tenantId) return new Response(null, { status: 404 });
  const reject = async () =>
    new Response(null, { status: (await deps.checkRateLimit(tenantId, false)).allowed ? 401 : 429 });
  if (!request.headers.has('x-zm-signature')) return reject();
  const body = await request.text();
  const secret = await deps.secret(tenantId);
  if (!secret || !verifyZoomSignature(secret, request.headers, body)) return reject();
  const limit = await deps.checkRateLimit(tenantId, true);
  if (!limit.allowed) {
    // Zoom retries server errors but drops the event on any 4xx.
    const seconds = Math.max(1, Math.ceil((limit.retryAfterMs ?? 0) / 1000));
    return new Response(null, { status: 503, headers: { 'Retry-After': String(seconds) } });
  }

  let event: ZoomEvent;
  try {
    event = JSON.parse(body);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!event?.payload || typeof event.event !== 'string') return new Response(null, { status: 400 });
  if (event.event === 'endpoint.url_validation') {
    const { plainToken } = event.payload;
    if (!plainToken || typeof plainToken !== 'string') return new Response(null, { status: 400 });
    return Response.json({ plainToken, encryptedToken: hmac(secret, plainToken) });
  }

  const account = await deps.activeAccount(tenantId);
  if (!account || account !== event.payload.account_id) return new Response(null, { status: 403 });
  if (/^phone\.(callee_(ringing|answered|ended|missed|call_element_completed)|caller_call_element_completed|voicemail_(received|transcript_completed)|recording(_transcript)?_completed)$/.test(event.event)) {
    await deps.enqueue(tenantId, event);
  }
  return new Response(null, { status: 200 });
}
