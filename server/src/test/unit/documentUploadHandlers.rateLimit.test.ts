import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import { AuthenticationError } from '@alga-psa/auth';

const state = vi.hoisted(() => ({
  withAuthResult: vi.fn(),
  validateAnyTenant: vi.fn(),
  buildContext: vi.fn(),
  createUploadSession: vi.fn(),
  receiveChunk: vi.fn(),
  tryConsumeAtomic: vi.fn(),
  runWithTenant: vi.fn(async (_t: string, cb: () => Promise<unknown>) => cb()),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  runWithTenant: (...a: [string, () => Promise<unknown>]) => state.runWithTenant(...a),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: any) => () => state.withAuthResult(fn),
}));
vi.mock('@alga-psa/users/actions', () => ({ findUserByIdForApi: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({ findUserById: vi.fn() }));
vi.mock('@/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: { validateApiKeyAnyTenant: (...a: unknown[]) => state.validateAnyTenant(...a) },
}));
vi.mock('@/lib/api/coManagedWorkspaceDenial', () => ({ coManagedWorkspaceDenial: vi.fn(async () => null) }));
vi.mock('@/lib/api/rateLimit/apiRateLimitConfigGetter', () => ({
  apiRateLimitConfigGetter: vi.fn(async () => ({ maxTokens: 120, refillRate: 1 })),
}));
vi.mock('@/lib/api/middleware/apiMiddleware', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/middleware/apiMiddleware')>()),
  buildAuthenticatedApiContext: (...a: unknown[]) => state.buildContext(...a),
}));
vi.mock('@alga-psa/documents/lib/documentUploadSessions', () => {
  class UploadSessionError extends Error {}
  return {
    UploadSessionError,
    abortUploadSession: vi.fn(),
    completeUploadSession: vi.fn(),
    createUploadSession: (...a: unknown[]) => state.createUploadSession(...a),
    findUploadSession: vi.fn(),
    isUploadSessionPurpose: () => true,
    receiveChunk: (...a: unknown[]) => state.receiveChunk(...a),
    UPLOAD_SESSION_PURPOSES: ['document'],
  };
});

import { createUploadHandler, putChunkHandler } from '@/lib/api/documentUploads/handlers';

const TENANT = 'tenant-1';
const API_KEY_ID = 'key-1';
const user = { user_id: 'u1' };

function apiKeyRequest(method: string, url: string, body?: BodyInit) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'x-api-key': 'secret', 'content-type': 'application/json' },
    body,
  });
}

describe('document upload handlers: API-key rate limiting', () => {
  const savedEnforce = process.env.RATE_LIMIT_ENFORCE;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RATE_LIMIT_ENFORCE = 'true';
    state.withAuthResult.mockRejectedValue(new AuthenticationError('no session'));
    state.validateAnyTenant.mockResolvedValue({ tenant: TENANT, api_key_id: API_KEY_ID });
    state.buildContext.mockResolvedValue({ tenant: TENANT, apiKeyId: API_KEY_ID, user });
    state.createUploadSession.mockResolvedValue({ sessionId: 's1', chunkSize: 1, maxFileSize: 1, expiresAt: 'x' });
    state.receiveChunk.mockResolvedValue({ committedOffset: 1, complete: false });
    vi.spyOn(TokenBucketRateLimiter, 'getInstance').mockReturnValue({ tryConsumeAtomic: state.tryConsumeAtomic } as any);
  });

  afterEach(() => {
    if (savedEnforce === undefined) delete process.env.RATE_LIMIT_ENFORCE;
    else process.env.RATE_LIMIT_ENFORCE = savedEnforce;
    vi.restoreAllMocks();
  });

  const deny = () => state.tryConsumeAtomic.mockResolvedValue({ allowed: false, remaining: 0, retryAfterMs: 4000 });

  async function expectThrottled(res: Response) {
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('4');
    expect(res.headers.get('X-RateLimit-Limit')).toBe('120');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(res.headers.get('X-RateLimit-Reset')).toBeTruthy();
    expect(state.tryConsumeAtomic).toHaveBeenCalledWith('api', TENANT, API_KEY_ID, 1, { config: { maxTokens: 120, refillRate: 1 }, failurePolicy: 'open' });
    expect(state.runWithTenant).not.toHaveBeenCalled();
  }

  it('createUploadHandler returns 429 and creates no session when the bucket is exhausted', async () => {
    deny();
    const res = await createUploadHandler(apiKeyRequest('POST', '/api/documents/uploads', JSON.stringify({ fileName: 'a.txt', size: 1 })));
    await expectThrottled(res);
    expect(state.createUploadSession).not.toHaveBeenCalled();
  });

  it('putChunkHandler returns 429 and writes no chunk when the bucket is exhausted', async () => {
    deny();
    const res = await putChunkHandler(apiKeyRequest('PUT', '/api/documents/uploads/s1', 'x'), 's1');
    await expectThrottled(res);
    expect(state.receiveChunk).not.toHaveBeenCalled();
  });

  it('an allowing bucket still reaches the handler', async () => {
    state.tryConsumeAtomic.mockResolvedValue({ allowed: true, remaining: 5 });
    const res = await createUploadHandler(apiKeyRequest('POST', '/api/documents/uploads', JSON.stringify({ fileName: 'a.txt', size: 1 })));
    expect(res.status).toBe(201);
    expect(state.tryConsumeAtomic).toHaveBeenCalledTimes(1);
    expect(state.createUploadSession).toHaveBeenCalledTimes(1);
  });

  it('a session principal is not rate limited', async () => {
    state.withAuthResult.mockImplementation(async (fn: any) => fn(user, { tenant: TENANT }));
    deny();
    const res = await createUploadHandler(new NextRequest('http://localhost/api/documents/uploads', {
      method: 'POST',
      body: JSON.stringify({ fileName: 'a.txt', size: 1 }),
    }));
    expect(res.status).toBe(201);
    expect(state.tryConsumeAtomic).not.toHaveBeenCalled();
    expect(state.createUploadSession).toHaveBeenCalledTimes(1);
  });
});
