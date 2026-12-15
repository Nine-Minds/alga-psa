import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn());
vi.mock('@/lib/notifications/sendEventEmail', () => ({ sendEventEmail: send }));

import { EventEmailRetryQueue } from '@/lib/notifications/EventEmailRetryQueue';

/**
 * A retried event email is read back out of Redis with JSON.parse, which hands back
 * `{type:'Buffer',data:[...]}` where an attachment Buffer used to be. nodemailer refuses
 * that shape ("chunk argument must be ... Received an instance of Object") so an SMTP
 * tenant loses the message outright, and Resend base64-encodes the literal string
 * "[object Object]". Ticket emails carrying an inline description image must survive.
 */
function createMockRedis() {
  const data = new Map<string, string>();
  const sets = new Map<string, Map<string, number>>();
  const members = (key: string) => {
    if (!sets.has(key)) sets.set(key, new Map());
    return sets.get(key)!;
  };

  return {
    _data: data,
    async get(key: string) {
      return data.get(key) ?? null;
    },
    async set(key: string, value: string) {
      data.set(key, value);
      return 'OK';
    },
    async del(key: string) {
      return data.delete(key) ? 1 : 0;
    },
    async zAdd(key: string, item: { score: number; value: string }) {
      members(key).set(item.value, item.score);
      return 1;
    },
    async zRem(key: string, member: string) {
      return members(key).delete(member) ? 1 : 0;
    },
    async zRangeByScore(key: string, min: number, max: number) {
      return [...members(key).entries()]
        .filter(([, score]) => score >= min && score <= max)
        .sort((a, b) => a[1] - b[1])
        .map(([value]) => value);
    },
    async zCard(key: string) {
      return members(key).size;
    },
    // Only two scripts exist: the recovery sweep (processing -> queue) and the claim
    // (queue -> processing). Both are keyed, so the key order tells them apart.
    async eval(_script: string, args: { keys: string[]; arguments: string[] }) {
      const [first, second] = args.keys;
      if (first.endsWith(':processing')) return 0; // nothing interrupted
      const id = args.arguments[0];
      if (!members(first).delete(id)) return 0;
      members(second).set(id, Number(args.arguments[1]));
      return 1;
    },
  };
}

describe('EventEmailRetryQueue inline attachments', () => {
  let redis: ReturnType<typeof createMockRedis>;
  let queue: any;

  beforeEach(async () => {
    send.mockReset().mockResolvedValue(undefined);
    redis = createMockRedis();
    queue = new (EventEmailRetryQueue as any)({ checkIntervalMs: 1_000_000 });
    await queue.initialize(async () => redis);
  });

  afterEach(async () => {
    await queue.shutdown();
  });

  it('hands the retry a real Buffer, not the JSON shape Redis stored', async () => {
    const image = Buffer.from('description-image-bytes');
    await queue.enqueue(
      {
        mailClass: 'ticket' as const,
        tenantId: 'tenant-1',
        to: 'assignee@example.test',
        subject: 'Ticket assigned',
        template: 'ticket-assigned',
        context: { ticket: { descriptionHtml: '<p><img src="cid:description-0"></p>' } },
        attachments: [
          { filename: 'jam.png', content: image, contentType: 'image/png', cid: 'description-0' },
          { filename: 'notes.txt', content: 'a string stays a string' },
        ],
      },
      { retryAfterMs: 1 }
    );

    // The stored payload is where the Buffer is lost.
    const stored = [...redis._data.values()].map((value) => JSON.parse(value)).find((value) => value.params);
    expect(stored.params.attachments[0].content).toEqual({ type: 'Buffer', data: [...image] });

    await new Promise((resolve) => setTimeout(resolve, 5));
    await queue.processReady();

    expect(send).toHaveBeenCalledOnce();
    const [inlineImage, textPart] = send.mock.calls[0][0].attachments;
    expect(Buffer.isBuffer(inlineImage.content)).toBe(true);
    expect(inlineImage.content.equals(image)).toBe(true);
    expect(inlineImage.content.toString('base64')).toBe(image.toString('base64'));
    expect(inlineImage.cid).toBe('description-0');
    expect(textPart.content).toBe('a string stays a string');
  });

  it('leaves an attachment-free retry payload untouched', async () => {
    const params = {
      mailClass: 'ticket' as const,
      tenantId: 'tenant-1',
      to: 'assignee@example.test',
      subject: 'Ticket assigned',
      template: 'ticket-assigned',
      context: {},
    };
    await queue.enqueue(params, { retryAfterMs: 1 });

    await new Promise((resolve) => setTimeout(resolve, 5));
    await queue.processReady();

    expect(send).toHaveBeenCalledExactlyOnceWith(params);
  });
});
