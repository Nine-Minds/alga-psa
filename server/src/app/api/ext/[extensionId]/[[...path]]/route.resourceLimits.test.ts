import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ finish: vi.fn(), fetch: vi.fn() }));
vi.mock('server/src/lib/extensions/gateway/auth', () => ({
  getTenantFromSessionAuth: async () => 'tenant',
  assertAccess: async () => ({
    tenantId: 'tenant', registryId: 'extension', installId: 'install', versionId: 'v1',
    endpoint: { path: '/hello' }, principal: { kind: 'msp', userId: 'user' },
  }),
  TenantAuthError: class extends Error {},
  ExtensionGatewayAccessError: class extends Error {},
}));
vi.mock('server/src/lib/extensions/gateway/executionAudit', () => ({
  startExtensionExecution: async () => 'audit-log', finishExtensionExecution: state.finish,
}));
vi.mock('server/src/lib/extensions/gateway/registry', () => ({
  getTenantInstall: async () => ({}),
  resolveVersion: async () => ({ content_hash: 'digest', version_id: 'v1', install_id: 'install' }),
}));
vi.mock('@/lib/api/standaloneProductGuards', () => ({ assertSessionProductAccess: async () => null }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => null }));
vi.mock('server/src/lib/db', () => ({ createTenantKnex: vi.fn() }));

import { GET } from './route';

function invoke() {
  vi.stubGlobal('fetch', state.fetch);
  return GET(new NextRequest('https://psa.example.test/api/ext/extension/hello', { headers: { 'x-request-id': 'fixture' } }), {
    params: Promise.resolve({ extensionId: 'extension', path: ['hello'] }),
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  state.fetch.mockReset();
  state.finish.mockReset();
});

describe('T011: extension gateway response bounds', () => {
  it('cancels an oversize stream before reading the whole response', async () => {
    vi.stubEnv('EXT_GATEWAY_MAX_RESPONSE_BYTES', '32');
    let pulls = 0;
    const cancel = vi.fn();
    state.fetch.mockResolvedValue(new Response(new ReadableStream({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(16));
      }, cancel,
    }, { highWaterMark: 0 })));
    const response = await invoke();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'bad_gateway', requestId: 'fixture' });
    expect(pulls).toBe(3);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('terminates a stalled body even when the stream ignores the transport abort signal', async () => {
    vi.stubEnv('EXT_GATEWAY_TIMEOUT_MS', '50');
    const cancel = vi.fn();
    state.fetch.mockResolvedValue(new Response(new ReadableStream({ cancel })));
    const response = await invoke();
    expect(response.status).toBe(502);
    expect(cancel).toHaveBeenCalledOnce();
    expect(state.finish).toHaveBeenLastCalledWith('audit-log', 'tenant', expect.objectContaining({ outcome: 'timeout' }));
    const [, init] = state.fetch.mock.calls[0];
    expect(init.signal.aborted).toBe(true);
  });

  it('rejects a large guest body before base64 decoding', async () => {
    vi.stubEnv('EXT_RUNNER_MAX_GUEST_BODY_BYTES', '3');
    const body = 'YWJjZA==';
    state.fetch.mockResolvedValue(Response.json({ status: 201, body_b64: body }));
    const decode = vi.spyOn(Buffer, 'from');
    expect((await invoke()).status).toBe(502);
    expect(decode).not.toHaveBeenCalledWith(body, 'base64');
  });

  it('passes through the application status, allowed headers and a permitted body', async () => {
    state.fetch.mockResolvedValue(new Response(JSON.stringify({ status: 201, body_b64: 'YWJj' }), {
      headers: { 'content-type': 'text/plain', 'x-ignored': 'hidden' },
    }));
    const response = await invoke();
    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.has('x-ignored')).toBe(false);
    expect(await response.text()).toBe('abc');
  });
});
