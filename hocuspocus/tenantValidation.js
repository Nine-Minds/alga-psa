import jwt from 'jsonwebtoken'
import { getHocuspocusJwtSecret } from './hocuspocusJwtSecret.js'

export function parseDocumentRoom(roomName) {
  if (!roomName || !roomName.startsWith('document:')) {
    return null;
  }
  const parts = roomName.split(':');
  if (parts.length !== 3) {
    return null;
  }
  const [, tenantId, documentId] = parts;
  if (!UUID.test(tenantId) || !UUID.test(documentId)) {
    return null;
  }
  return { tenantId, documentId };
}

export function parseTicketRoom(roomName) {
  if (!roomName || !roomName.startsWith('ticket:')) {
    return null;
  }

  const parts = roomName.split(':');
  if (parts.length !== 3) {
    return null;
  }

  const [, tenantId, ticketId] = parts;
  if (!tenantId || !ticketId) {
    return null;
  }

  return { tenantId, ticketId };
}

export function validateDocumentRoomToken(roomName, token, now = Date.now(), expectedWriterId) {
  const parsedRoom = parseDocumentRoom(roomName);
  if (!parsedRoom) throw new Error('Invalid document room');
  if (!token) throw new Error('Document validation failed: missing token');

  let claims;
  try {
    claims = jwt.verify(token, getHocuspocusJwtSecret(), {
      algorithms: ['HS256'], audience: 'document-room', issuer: 'alga-psa',
      clockTimestamp: Math.floor(now / 1000),
    });
  } catch (error) {
    throw new Error(`Document validation failed: ${error instanceof Error ? error.message : 'invalid token'}`);
  }
  if (claims?.scope !== 'document-room' || claims.tenantId !== parsedRoom.tenantId ||
      claims.documentId !== parsedRoom.documentId || typeof claims.userId !== 'string' || !UUID.test(claims.userId) ||
      (expectedWriterId !== undefined && claims.userId !== expectedWriterId) ||
      typeof claims.jti !== 'string' || !UUID.test(claims.jti) ||
      claims.aud !== 'document-room' || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.exp <= claims.iat || claims.exp - claims.iat > 300 || claims.iat > Math.floor(now / 1000) + 5) {
    throw new Error('Document validation failed: room or token scope mismatch');
  }
  return {
    status: 'ok',
    tenantId: claims.tenantId,
    documentId: claims.documentId,
    userId: claims.userId,
  };
}

const roomValidators = new Map([
  ['document', validateDocumentAdmission],
  ['ticket', validateTicketAdmission],
  ['tenant', validateTicketChangesAdmission],
  ['notification-signals', validateNotificationSignalRoom],
  // LEVERAGE: friction legacy-notification-room-window — remove this entry alongside the rollout flag.
  ['notifications', validateLegacyNotificationRoom],
]);

/** Pending document admission grants no access before protocol authentication. */
export function validateDocumentRoomAccess(roomName, request, options) {
  const prefix = typeof roomName === 'string' ? roomName.split(':', 1)[0] : undefined;
  const validate = roomValidators.get(prefix);
  if (!validate) throw new Error('Unrecognized room');
  return validate(roomName, request, options);
}

function validateTicketChangesAdmission(roomName, _request, options) {
  const parts = roomName.split(':');
  if (parts.length !== 3 || parts[2] !== TICKET_CHANGES || !UUID.test(parts[1])) throw new Error('Invalid ticket change room');
  // Hocuspocus sends provider tokens in an authentication protocol message;
  // they are not part of the WebSocket upgrade URL.
  const token = options?.token;
  if (!token) throw new Error('Ticket change validation failed: missing token');
  let claims;
  try {
    claims = jwt.verify(token, getHocuspocusJwtSecret(), { algorithms: ['HS256'], audience: TICKET_CHANGES, ignoreExpiration: true });
  } catch (error) { throw new Error(`Ticket change validation failed: ${error instanceof Error ? error.message : 'invalid token'}`); }
  const now = Math.floor((options?.now ?? Date.now()) / 1000);
  if (claims?.scope !== TICKET_CHANGES || claims.tenantId !== parts[1] || typeof claims.userId !== 'string' || !UUID.test(claims.userId) ||
    typeof claims.sessionId !== 'string' || !UUID.test(claims.sessionId) || !Number.isSafeInteger(claims.exp) ||
    !Number.isSafeInteger(claims.iat) || claims.exp <= claims.iat || claims.exp - claims.iat > MAX_SIGNAL_TTL_SECONDS ||
    claims.iat > now + SIGNAL_CLOCK_TOLERANCE_SECONDS || claims.exp < now - SIGNAL_CLOCK_TOLERANCE_SECONDS) {
    throw new Error('Ticket change validation failed: room or token scope mismatch');
  }
  return { status: 'ok', tenantId: parts[1], userId: claims.userId, sessionId: claims.sessionId, expiresAt: claims.exp * 1000 };
}

function validateTicketAdmission(roomName, request) {
  const parsedTicketRoom = parseTicketRoom(roomName);
  if (!parsedTicketRoom) throw new Error('Invalid ticket room');

  if (!request?.url) {
    throw new Error('Ticket validation failed: missing request URL');
  }

  let token = null;
  try {
    const url = new URL(request.url, 'http://localhost');
    token = url.searchParams.get('token');
  } catch (error) {
    console.error('[Hocuspocus] Failed to parse request URL for ticket validation:', error);
    throw new Error('Ticket validation failed: invalid request URL');
  }

  if (!token) {
    throw new Error('Ticket validation failed: missing token');
  }

  let claims;
  try {
    claims = jwt.verify(token, getHocuspocusJwtSecret());
  } catch (error) {
    throw new Error(`Ticket validation failed: ${error instanceof Error ? error.message : 'invalid token'}`);
  }

  if (claims?.tenantId !== parsedTicketRoom.tenantId) {
    throw new Error('Ticket validation failed: room tenant mismatch');
  }

  if (claims?.ticketId !== parsedTicketRoom.ticketId) {
    throw new Error('Ticket validation failed: room ticket mismatch');
  }

  if (typeof claims.userId !== 'string' || !claims.userId) {
    throw new Error('Ticket validation failed: missing user');
  }

  return {
    status: 'ok',
    tenantId: parsedTicketRoom.tenantId,
    ticketId: parsedTicketRoom.ticketId,
    userId: claims.userId,
  };
}

function validateDocumentAdmission(roomName, _request, options) {
  const parsedRoom = parseDocumentRoom(roomName);
  if (!parsedRoom) throw new Error('Invalid document room');
  // The protocol token arrives after onConnect. Pending sockets do not get
  // document access until the authentication hook approves the writer.
  const token = options?.credential;
  if (!token && options?.allowPendingAuthentication) {
    return { status: 'pending-authentication', tenantId: parsedRoom.tenantId };
  }
  const claims = validateDocumentRoomToken(roomName, token, options?.now);
  return {
    ...claims,
    credential: token,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOTIFICATION_SIGNALS = 'notification-signals';
const TICKET_CHANGES = 'ticket-changes';
/** Lifetime ceiling, measured from the claims only (exp - iat). */
export const MAX_SIGNAL_TTL_SECONDS = 300;
/** Leeway for the two comparisons that cross a clock boundary (iat, exp). */
export const SIGNAL_CLOCK_TOLERANCE_SECONDS = 60;

function parseNotificationRoom(roomName, prefix) {
  const parts = typeof roomName === 'string' ? roomName.split(':') : [];
  if (parts.length !== 3 || parts[0] !== prefix || !UUID.test(parts[1]) || !UUID.test(parts[2])) return null;
  return { tenantId: parts[1], userId: parts[2] };
}

function getRequestToken(request) {
  try {
    return new URL(request?.url || '', 'http://localhost').searchParams.get('token');
  } catch {
    throw new Error('Notification validation failed: invalid request URL');
  }
}

/** Verifies a notification-signals token against the room's tenant and user. */
function verifyNotificationToken(token, room, now) {
  const nowSeconds = Math.floor(now / 1000);
  let claims;
  try {
    claims = jwt.verify(token, getHocuspocusJwtSecret(), {
      algorithms: ['HS256'],
      audience: NOTIFICATION_SIGNALS,
      // exp is judged below with the same inclusive +-60s leeway as iat;
      // jsonwebtoken's own check is exclusive at the boundary.
      ignoreExpiration: true,
    });
  } catch (error) {
    throw new Error(`Notification validation failed: ${error instanceof Error ? error.message : 'invalid token'}`);
  }
  if (
    claims?.scope !== NOTIFICATION_SIGNALS ||
    claims.tenantId !== room.tenantId ||
    claims.userId !== room.userId ||
    typeof claims.sessionId !== 'string' || !UUID.test(claims.sessionId) ||
    !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat) ||
    // Lifetime comes from the claims alone, so a fast or slow issuer clock cannot stretch it.
    claims.exp <= claims.iat || claims.exp - claims.iat > MAX_SIGNAL_TTL_SECONDS ||
    // Absolute instants compare two clocks (web vs hocuspocus), so they get leeway.
    claims.iat > nowSeconds + SIGNAL_CLOCK_TOLERANCE_SECONDS ||
    claims.exp < nowSeconds - SIGNAL_CLOCK_TOLERANCE_SECONDS
  ) {
    throw new Error('Notification validation failed: room or token scope mismatch');
  }
  return claims;
}

export function validateNotificationSignalRoom(roomName, request, { now = Date.now() } = {}) {
  const room = parseNotificationRoom(roomName, NOTIFICATION_SIGNALS);
  if (!room) throw new Error('Invalid notification signal room');
  const token = getRequestToken(request);
  if (!token) throw new Error('Notification validation failed: missing token');
  const claims = verifyNotificationToken(token, room, now);
  return {
    status: 'ok',
    tenantId: room.tenantId,
    userId: room.userId,
    sessionId: claims.sessionId,
    expiresAt: claims.exp * 1000,
  };
}

export function isLegacyNotificationRoomsEnabled() {
  return process.env.HOCUSPOCUS_LEGACY_NOTIFICATION_ROOMS === 'true';
}

const SESSION_EXCHANGE_TIMEOUT_MS = 5000;

function getRequestHeader(request, name) {
  const headers = request?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const value = headers[name];
  return Array.isArray(value) ? value.join('; ') : value ?? null;
}

/**
 * Proves who opened a legacy socket. Pre-signal bundles send no token, but the
 * upgrade request carries the browser's session cookie. The web's own
 * live-token endpoint resolves that cookie (revocation, owner and user type
 * included) and mints a signal token for the session's user, which is then
 * verified against the room exactly like a signal-room token. Nothing here
 * trusts the room name or any other client input for identity.
 */
async function exchangeSessionForToken(request) {
  const url = process.env.NOTIFICATION_LIVE_TOKEN_URL;
  if (!url) throw new Error('Legacy notification validation failed: NOTIFICATION_LIVE_TOKEN_URL is not set');
  const cookie = getRequestHeader(request, 'cookie');
  if (!cookie) throw new Error('Legacy notification validation failed: missing session');
  let response;
  try {
    response = await fetch(url, {
      headers: { cookie, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(SESSION_EXCHANGE_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Legacy notification validation failed: session check unavailable (${error instanceof Error ? error.message : 'error'})`);
  }
  if (!response.ok) throw new Error(`Legacy notification validation failed: session refused (${response.status})`);
  const body = await response.json().catch(() => null);
  if (typeof body?.token !== 'string') throw new Error('Legacy notification validation failed: invalid session response');
  return body.token;
}

// One verdict per (upgrade request, room), so the server gate and
// NotificationExtension share a single session exchange. Keyed by room as well:
// one hocuspocus socket can multiplex several documents, and a verdict for the
// caller's own room must never answer for another.
const legacyVerdicts = new WeakMap();

/**
 * Legacy `notifications:<tenant>:<user>` rooms. Denied unless the rollout
 * window flag is set. With the window open, the caller must still prove the
 * room is their own: a presented token is verified as-is; otherwise the
 * session cookie is exchanged for one (see exchangeSessionForToken). Either way
 * the token's tenant and user must equal the room's. Returns a promise.
 */
export function validateLegacyNotificationRoom(roomName, request, { now } = {}) {
  const memo = request && typeof request === 'object'
    ? legacyVerdicts.get(request) ?? legacyVerdicts.set(request, new Map()).get(request)
    : null;
  if (memo?.has(roomName)) return memo.get(roomName);
  const verdict = (async () => {
    if (!isLegacyNotificationRoomsEnabled()) {
      throw new Error('Legacy notification rooms are no longer supported');
    }
    const room = parseNotificationRoom(roomName, 'notifications');
    if (!room) throw new Error('Invalid legacy notification room');
    const token = getRequestToken(request) || await exchangeSessionForToken(request);
    const claims = verifyNotificationToken(token, room, now ?? Date.now());
    return {
      status: 'ok',
      legacy: true,
      tenantId: room.tenantId,
      userId: room.userId,
      sessionId: claims.sessionId,
      expiresAt: claims.exp * 1000,
    };
  })();
  memo?.set(roomName, verdict);
  return verdict;
}
