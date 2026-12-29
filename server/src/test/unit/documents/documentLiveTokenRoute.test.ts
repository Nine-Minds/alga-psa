import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { signDocumentRoomToken } from '@shared/lib/documentRoomToken';

const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  getApiKeyUserOverride: vi.fn(),
  getDocumentRoomToken: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({ getSession: auth.getSession, getApiKeyUserOverride: auth.getApiKeyUserOverride }));
vi.mock('@alga-psa/documents/actions/collaborativeEditingActions', () => ({ getDocumentRoomToken: auth.getDocumentRoomToken }));

import { GET } from '@/app/api/documents/[documentId]/live-token/route';

describe('document live-token route', () => {
  it('gates minting on session identity and document authorization', async () => {
    const userId = randomUUID(), tenantId = randomUUID(), documentId = randomUUID();
    const request = new Request(`https://app.example.test/api/documents/${documentId}/live-token`);
    const context = { params: Promise.resolve({ documentId }) };
    auth.getSession.mockResolvedValueOnce(null);
    expect((await GET(request, context)).status).toBe(401);
    expect(auth.getDocumentRoomToken).not.toHaveBeenCalled();

    auth.getSession.mockResolvedValue({ user: { tenant: tenantId, id: userId } });
    auth.getApiKeyUserOverride.mockReturnValueOnce({ user_id: userId });
    expect((await GET(request, context)).status).toBe(401);
    auth.getDocumentRoomToken.mockResolvedValueOnce({ permissionError: 'Access denied' });
    expect((await GET(request, context)).status).toBe(403);
    const token = signDocumentRoomToken({ tenantId, documentId, userId });
    auth.getDocumentRoomToken.mockResolvedValueOnce({ token, expiresAt: Date.now() + 300_000 });
    const response = await GET(request, context);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const { payload, header } = jwt.decode((await response.json()).token, { complete: true })!;
    expect(header.alg).toBe('HS256');
    expect(payload).toMatchObject({ aud: 'document-room', scope: 'document-room', tenantId, documentId, userId });
    const claims = payload as jwt.JwtPayload;
    expect(claims.exp! - claims.iat!).toBe(300);
    expect(auth.getDocumentRoomToken).toHaveBeenCalledWith(documentId);
  });
});
