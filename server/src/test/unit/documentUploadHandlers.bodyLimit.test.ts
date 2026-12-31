import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  withAuthResult: vi.fn(),
  createUploadSession: vi.fn(),
  UploadSessionError: class extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
      super(message);
    }
  },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  runWithTenant: (_t: string, cb: () => Promise<unknown>) => cb(),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: any) => () => state.withAuthResult(fn),
}));
vi.mock('@alga-psa/users/actions', () => ({ findUserByIdForApi: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({ findUserById: vi.fn() }));
vi.mock('@/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: { validateApiKeyAnyTenant: vi.fn() },
}));
vi.mock('@/lib/api/coManagedWorkspaceDenial', () => ({ coManagedWorkspaceDenial: vi.fn(async () => null) }));
vi.mock('@alga-psa/documents/lib/documentUploadSessions', () => ({
  UploadSessionError: state.UploadSessionError,
  abortUploadSession: vi.fn(),
  completeUploadSession: vi.fn(),
  createUploadSession: (...a: unknown[]) => state.createUploadSession(...a),
  findUploadSession: vi.fn(),
  isUploadSessionPurpose: () => true,
  receiveChunk: vi.fn(),
  UPLOAD_SESSION_PURPOSES: ['document'],
}));

import { createUploadHandler } from '@/lib/api/documentUploads/handlers';

const CAP = 16 * 1024;
const CHUNK = 4 * 1024;
const OVERSIZED = 5 * 1024 * 1024;
const user = { user_id: 'u1' };
const encoder = new TextEncoder();

/** Valid JSON of exactly `size` bytes, so only the size limit can refuse it. */
function jsonOfSize(size: number): string {
  const frame = JSON.stringify({ fileName: 'a.txt', size: 1, padding: '' });
  return JSON.stringify({ fileName: 'a.txt', size: 1, padding: 'x'.repeat(size - frame.length) });
}

/** A body that records how much of it was pulled and whether it was cancelled. */
function countingStream(text: string) {
  const bytes = encoder.encode(text);
  const seen = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (seen.pulled >= bytes.length) return controller.close();
      const chunk = bytes.slice(seen.pulled, seen.pulled + CHUNK);
      seen.pulled += chunk.length;
      controller.enqueue(chunk);
    },
    cancel() {
      seen.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { stream, seen };
}

function uploadRequest(body: BodyInit, headers: Record<string, string> = {}) {
  return new NextRequest('http://localhost/api/documents/uploads', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    duplex: 'half',
  } as ConstructorParameters<typeof NextRequest>[1]);
}

async function expectTooLarge(res: Response) {
  expect(res.status).toBe(413);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(await res.json()).toEqual({
    error: { code: 'PAYLOAD_TOO_LARGE', message: expect.any(String), limit: CAP },
  });
  expect(state.createUploadSession).not.toHaveBeenCalled();
}

async function expectInvalid(res: Response) {
  expect(res.status).toBe(400);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect((await res.json()).error.code).toBe('INVALID_REQUEST');
  expect(state.createUploadSession).not.toHaveBeenCalled();
}

describe('createUploadHandler: bounded JSON body', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.withAuthResult.mockImplementation(async (fn: any) => fn(user, { tenant: 'tenant-1' }));
    state.createUploadSession.mockResolvedValue({ sessionId: 's1', chunkSize: 1, maxFileSize: 1, expiresAt: 'x' });
  });

  const forbid = () => state.createUploadSession.mockRejectedValue(
    new state.UploadSessionError(403, 'FORBIDDEN', 'Permission denied'),
  );

  it('refuses an oversized Content-Length without reading the body', async () => {
    const { stream, seen } = countingStream(jsonOfSize(OVERSIZED));
    const res = await createUploadHandler(uploadRequest(stream, { 'content-length': String(OVERSIZED) }));
    await expectTooLarge(res);
    expect(seen.pulled).toBe(0);
  });

  it.each([
    ['without Content-Length', {}],
    ['with an understated Content-Length', { 'content-length': '100' }],
  ])('stops reading an oversized stream %s', async (_label, headers: Record<string, string>) => {
    const { stream, seen } = countingStream(jsonOfSize(OVERSIZED));
    const res = await createUploadHandler(uploadRequest(stream, headers));
    await expectTooLarge(res);
    expect(seen.pulled).toBeLessThanOrEqual(CAP + 2 * CHUNK);
    expect(seen.cancelled).toBe(true);
  });

  it('refuses a malformed Content-Length without reading the body', async () => {
    const { stream, seen } = countingStream(jsonOfSize(100));
    const res = await createUploadHandler(uploadRequest(stream, { 'content-length': '10abc' }));
    await expectInvalid(res);
    expect(seen.pulled).toBe(0);
  });

  it('refuses an oversized body before asking whether the caller may upload', async () => {
    forbid();
    const res = await createUploadHandler(uploadRequest(jsonOfSize(CAP + 1)));
    await expectTooLarge(res);
  });

  it('still answers 403 to the same caller with a small body', async () => {
    forbid();
    const res = await createUploadHandler(uploadRequest(jsonOfSize(100)));
    expect(res.status).toBe(403);
    expect(state.createUploadSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['with', true],
    ['without', false],
  ])('creates a session from a small body %s Content-Length', async (_label, declare) => {
    const body = JSON.stringify({
      fileName: 'a.txt', mimeType: 'text/plain', size: 1, entityType: 'ticket', entityId: 't1',
      folderPath: '/Docs', isClientVisible: true, commentAttachmentDraft: true,
    });
    const headers: Record<string, string> = declare ? { 'content-length': String(encoder.encode(body).length) } : {};
    const res = await createUploadHandler(uploadRequest(body, headers));
    expect(res.status).toBe(201);
    expect(state.createUploadSession).toHaveBeenCalledWith({
      knex: {},
      tenant: 'tenant-1',
      user,
      purpose: 'document',
      fileName: 'a.txt',
      mimeType: 'text/plain',
      size: 1,
      entityType: 'ticket',
      entityId: 't1',
      options: { commentAttachmentDraft: true, folder_path: '/Docs', isClientVisible: true },
    });
  });

  it('accepts the longest realistic body with every long character escaped', async () => {
    const escaped = (count: number) => '\\u00e9'.repeat(count);
    const body = `{"purpose":"document","fileName":"${escaped(255)}","mimeType":"application/vnd.openxmlformats-officedocument.wordprocessingml.document",`
      + `"size":104857600,"entityType":"project_task","entityId":"00000000-0000-0000-0000-000000000000",`
      + `"folderPath":"${escaped(500)}","isClientVisible":false,"commentAttachmentDraft":false}`;
    const res = await createUploadHandler(uploadRequest(body, { 'content-length': String(body.length) }));
    expect(res.status).toBe(201);
    expect(state.createUploadSession).toHaveBeenCalledWith(expect.objectContaining({ fileName: 'é'.repeat(255) }));
  });

  it.each([
    ['invalid JSON', '{"fileName":'],
    ['an empty body', ''],
    ['null', 'null'],
  ])('answers 400 to %s', async (_label, body) => {
    const res = await createUploadHandler(uploadRequest(body));
    await expectInvalid(res);
  });
});
