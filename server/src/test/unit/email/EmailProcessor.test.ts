import { format } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { EmailQueueJob } from '@alga-psa/shared/interfaces/inbound-email.interfaces';
import { EmailProcessor } from '../../../services/email/EmailProcessor';
import { EmailQueueService } from '../../../services/email/queue/EmailQueueService';

const mocks = vi.hoisted(() => ({
  getMessageDetails: vi.fn(),
  insert: vi.fn(),
}));

vi.mock('@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter', () => ({
  MicrosoftGraphAdapter: class {
    getMessageDetails = mocks.getMessageDetails;
  },
}));
vi.mock('@alga-psa/shared/services/email/microsoftEmailProviderConfig', () => ({
  buildMicrosoftEmailProviderConfig: async (config: unknown) => config,
}));
vi.mock('@alga-psa/db/connection', () => ({
  getConnection: async () => ({ schema: { hasTable: async () => true } }),
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => ({
      where: () => ({ select: async () => [{ provider_type: 'microsoft' }] }),
      insert: mocks.insert,
    }),
  }),
}));

it('logs safe Graph fields and rethrows the original email fetch error for retry', async () => {
  const job: EmailQueueJob = {
    id: 'job-1',
    tenant: 'tenant-1',
    provider: 'microsoft',
    messageId: 'message-1',
    providerId: 'provider-1',
    webhookData: {},
    attempt: 1,
    maxRetries: 3,
    createdAt: new Date().toISOString(),
  };
  const detail = 'synthetic-sensitive-fetch-message';
  const body = 'synthetic-sensitive-fetch-response';
  const requestId = 'af5437e9-0a6f-4fb1-b447-de0044ba48db';
  const failure = Object.assign(new Error(detail), {
    status: 429,
    code: 'TooManyRequests',
    requestId,
    responseBody: { error: { message: body } },
  });
  mocks.getMessageDetails.mockRejectedValueOnce(failure);
  // A failed database insert can echo the same error message in its SQL.
  mocks.insert.mockRejectedValueOnce(new Error(`Insert failed for ${detail}`));
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await expect(new EmailProcessor().processEmail(job)).rejects.toBe(failure);
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({
      processing_status: 'failed',
      error_message: detail,
    }));
    expect(errors).toHaveBeenCalledWith(
      '❌ Failed to process email message-1:',
      { status: 429, code: 'TooManyRequests', requestId },
    );
    expect(errors).toHaveBeenCalledWith(
      '❌ Failed to record processed message message-1:',
      { status: undefined, code: undefined, requestId: undefined },
    );
    const logs = [...errors.mock.calls, ...info.mock.calls].map(args => format(...args)).join('\n');
    expect(logs).not.toContain(detail);
    expect(logs).not.toContain(body);
  } finally {
    info.mockRestore();
    errors.mockRestore();
  }
});

it('keeps the rethrown Graph error out of queue logs and schedules the normal retry', async () => {
  const job: EmailQueueJob = {
    id: 'job-2',
    tenant: 'tenant-1',
    provider: 'microsoft',
    messageId: 'message-2',
    providerId: 'provider-1',
    webhookData: {},
    attempt: 0,
    maxRetries: 3,
    createdAt: new Date().toISOString(),
  };
  const detail = 'synthetic-sensitive-queued-message';
  const requestId = 'af5437e9-0a6f-4fb1-b447-de0044ba48db';
  mocks.getMessageDetails.mockRejectedValueOnce(Object.assign(new Error(detail), {
    status: 429,
    code: 'TooManyRequests',
    requestId,
  }));
  const queue = new EmailQueueService();
  const lPush = vi.fn().mockResolvedValue(1);
  // Use the queue's real job and backoff handlers without connecting to Redis.
  const client = vi.spyOn(queue as unknown as { getClient: () => Promise<{ lPush: typeof lPush }> }, 'getClient')
    .mockResolvedValue({ lPush });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.useFakeTimers();
  try {
    await queue['processEmailJob'](job);
    expect(errors).toHaveBeenCalledWith(
      '❌ Failed to process email job job-2:',
      { status: 429, code: 'TooManyRequests', requestId },
    );
    expect(lPush).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(lPush).toHaveBeenCalledWith('email:processing:queue', JSON.stringify({ ...job, attempt: 1 }));
    const logs = [...errors.mock.calls, ...info.mock.calls].map(args => format(...args)).join('\n');
    expect(logs).not.toContain(detail);
  } finally {
    vi.useRealTimers();
    info.mockRestore();
    errors.mockRestore();
    client.mockRestore();
  }
});
