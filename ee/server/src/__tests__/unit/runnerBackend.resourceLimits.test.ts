import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerExecutePayload } from '../../lib/extensions/runner/backend';

const payload: RunnerExecutePayload = {
  context: {},
  http: { method: 'GET', path: '/', query: {}, headers: {} },
  limits: { timeout_ms: 500 },
};

describe('T012: EE runner backend streamed bounds', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('cancels oversized and stalled responses', async () => {
    vi.stubEnv('RUNNER_BACKEND', 'knative');
    vi.stubEnv('RUNNER_BASE_URL', 'http://runner.test');
    vi.stubEnv('EXT_GATEWAY_MAX_RESPONSE_BYTES', '64');
    const cancel = vi.fn();
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(65)); },
        cancel,
      }, { highWaterMark: 0 })))
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
      .mockResolvedValueOnce(Response.json({ status: 201, headers: { 'content-type': 'text/plain' }, body_b64: 'YWJj' }));
    vi.stubGlobal('fetch', fetch);
    const backend = (await import('../../lib/extensions/runner/backend')).getRunnerBackend();
    await expect(backend.execute(payload, { requestId: 'oversized', timeoutMs: 500 })).rejects.toThrow(/too large/i);
    await expect(backend.execute(payload, { requestId: 'stalled', timeoutMs: 50 })).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledTimes(2);
    vi.stubEnv('EXT_GATEWAY_MAX_RESPONSE_BYTES', '128');
    await expect(backend.execute(payload, { requestId: 'normal', timeoutMs: 500 })).resolves.toMatchObject({
      status: 201, body: Buffer.from('abc'),
    });
  });
});
