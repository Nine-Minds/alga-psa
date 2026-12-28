import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { readServiceSecret } from './serviceSecret';

export interface DocumentRoomClaims extends jwt.JwtPayload {
  scope: 'document-room';
  tenantId: string;
  documentId: string;
  userId: string;
}

export const DOCUMENT_ROOM_TOKEN_TTL_SECONDS = 300;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DEV_JWT_SECRET = 'dev-hocuspocus-jwt-secret';

function getSigningSecret(): string {
  const configured = readServiceSecret('HOCUSPOCUS_JWT_SECRET');
  if (process.env.NODE_ENV === 'production' && (!configured || configured === DEV_JWT_SECRET)) {
    throw new Error('A private HOCUSPOCUS_JWT_SECRET is required');
  }
  return configured || DEV_JWT_SECRET;
}

export function signDocumentRoomToken(input: { tenantId: string; documentId: string; userId: string }): string {
  return jwt.sign({ ...input, scope: 'document-room' }, getSigningSecret(), {
    algorithm: 'HS256',
    audience: 'document-room',
    issuer: 'alga-psa',
    // The Hocuspocus protocol does not reauthenticate an already-open socket.
    // Active edits are reauthorized on every message; reconnects request a new
    // token and expired tokens cannot start another session.
    expiresIn: DOCUMENT_ROOM_TOKEN_TTL_SECONDS,
    jwtid: randomUUID(),
  });
}

export function verifyDocumentRoomToken(token: string): DocumentRoomClaims {
  const claims = jwt.verify(token, getSigningSecret(), {
    algorithms: ['HS256'],
    audience: 'document-room',
    issuer: 'alga-psa',
  }) as DocumentRoomClaims;
  if (claims.scope !== 'document-room' || claims.aud !== 'document-room' ||
      !UUID.test(claims.tenantId) || !UUID.test(claims.documentId) || !UUID.test(claims.userId) ||
      typeof claims.jti !== 'string' || !UUID.test(claims.jti) ||
      typeof claims.iat !== 'number' || typeof claims.exp !== 'number' ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.exp <= claims.iat || claims.exp - claims.iat > DOCUMENT_ROOM_TOKEN_TTL_SECONDS ||
      claims.iat > Math.floor(Date.now() / 1000) + 5) {
    throw new Error('Invalid document room credential');
  }
  return claims;
}
