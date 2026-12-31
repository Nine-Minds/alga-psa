import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';

// Only this file's import of the global setup sees the mock; the real setup
// runs in the vitest main process and provisions the server checked below.
const { createTimeSkipping } = vi.hoisted(() => ({ createTimeSkipping: vi.fn() }));
vi.mock('@temporalio/testing', () => ({ TestWorkflowEnvironment: { createTimeSkipping } }));

import provisionTimeSkippingServer from './time-skipping-server.global-setup';

describe('time-skipping test server provisioning', () => {
  it('is cached locally before any engine test creates an environment', () => {
    expect(inject('temporalTimeSkippingServerProvisioned')).toBe(true);
    const cached = readdirSync(tmpdir()).filter((file) => file.startsWith('temporal-test-server-sdk-typescript-'));
    expect(cached).not.toHaveLength(0);
  });
});

function fakeProject() {
  return { provide: vi.fn() } as unknown as TestProject & { provide: ReturnType<typeof vi.fn> };
}

describe('provisionTimeSkippingServer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createTimeSkipping.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries a test-server download whose body was truncated mid-transfer', async () => {
    const teardown = vi.fn().mockResolvedValue(undefined);
    createTimeSkipping
      .mockRejectedValueOnce(
        new Error(
          'Failed to start ephemeral server: error decoding response body: error reading a body from connection: end of file before message length reached',
        ),
      )
      .mockResolvedValueOnce({ teardown });
    const project = fakeProject();

    const provisioned = provisionTimeSkippingServer(project);
    await vi.runAllTimersAsync();
    await provisioned;

    expect(createTimeSkipping).toHaveBeenCalledTimes(2);
    expect(teardown).toHaveBeenCalledOnce();
    expect(project.provide).toHaveBeenCalledWith('temporalTimeSkippingServerProvisioned', true);
  });

  it('fails immediately on an error that is not transport-shaped', async () => {
    createTimeSkipping.mockRejectedValue(new Error('Failed to start ephemeral server: permission denied'));
    const project = fakeProject();

    await expect(provisionTimeSkippingServer(project)).rejects.toThrow('permission denied');
    expect(createTimeSkipping).toHaveBeenCalledTimes(1);
    expect(project.provide).not.toHaveBeenCalled();
  });
});

describe('time-skipping server start retry', () => {
  const slowStart = new Error(
    'Failed to start ephemeral server: Failed connecting to test server after 5 seconds, last error: Some(TonicTransportError(...))',
  );

  // Re-evaluate the setup file against this file's mocked SDK, from the bare
  // mock each time so wrappers do not stack.
  async function patchedEnvironment() {
    const { TestWorkflowEnvironment } = await import('@temporalio/testing');
    TestWorkflowEnvironment.createTimeSkipping = createTimeSkipping;
    vi.resetModules();
    await import('./time-skipping-server.setup');
    return TestWorkflowEnvironment;
  }

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createTimeSkipping.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts another server when the first never accepts connections', async () => {
    const environment = { teardown: vi.fn() };
    createTimeSkipping.mockRejectedValueOnce(slowStart).mockResolvedValueOnce(environment);

    await expect((await patchedEnvironment()).createTimeSkipping()).resolves.toBe(environment);
    expect(createTimeSkipping).toHaveBeenCalledTimes(2);
  });

  it('gives up after three slow starts and does not retry other failures', async () => {
    createTimeSkipping.mockRejectedValue(slowStart);
    await expect((await patchedEnvironment()).createTimeSkipping()).rejects.toThrow('Failed connecting to test server');
    expect(createTimeSkipping).toHaveBeenCalledTimes(3);

    createTimeSkipping.mockReset();
    createTimeSkipping.mockRejectedValue(new Error('Failed to start ephemeral server: permission denied'));
    await expect((await patchedEnvironment()).createTimeSkipping()).rejects.toThrow('permission denied');
    expect(createTimeSkipping).toHaveBeenCalledTimes(1);
  });
});
