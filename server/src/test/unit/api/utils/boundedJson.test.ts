import { describe, expect, it, vi } from 'vitest';
import { BadRequestError, PayloadTooLargeError } from '@/lib/api/middleware/apiErrors';
import { readBoundedJson } from '@/lib/api/utils/boundedJson';

const encoder = new TextEncoder();

function streamOf(chunks: Uint8Array[], source: UnderlyingDefaultSource<Uint8Array> = {}) {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < chunks.length) controller.enqueue(chunks[next++]);
      else controller.close();
    },
    ...source,
  }, { highWaterMark: 0 });
}

function requestOf(body: ReadableStream<Uint8Array> | null, contentLength?: string) {
  const headers = new Headers();
  if (contentLength !== undefined) headers.set('content-length', contentLength);
  return { headers, body };
}

const requestFor = (text: string) => requestOf(streamOf([encoder.encode(text)]));

describe('readBoundedJson', () => {
  // `{"a":"xx"}` is 10 bytes.
  const tenBytes = '{"a":"xx"}';

  it('accepts a body exactly at the cap, declared or not', async () => {
    await expect(readBoundedJson(requestFor(tenBytes), 10)).resolves.toEqual({ a: 'xx' });
    await expect(readBoundedJson(requestOf(streamOf([encoder.encode(tenBytes)]), '10'), 10))
      .resolves.toEqual({ a: 'xx' });
  });

  it('refuses a body one byte over the cap with the limit attached', async () => {
    const refusal = readBoundedJson(requestFor(tenBytes), 9);
    await expect(refusal).rejects.toBeInstanceOf(PayloadTooLargeError);
    await expect(refusal).rejects.toMatchObject({ details: { limit: 9 } });
  });

  it('counts across chunks', async () => {
    const bytes = encoder.encode(tenBytes);
    const body = streamOf([bytes.slice(0, 5), bytes.slice(5)]);
    await expect(readBoundedJson(requestOf(body), 9)).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it('refuses a single huge chunk and cancels the stream', async () => {
    const cancel = vi.fn();
    const body = streamOf([new Uint8Array(5 * 1024 * 1024)], { cancel });
    await expect(readBoundedJson(requestOf(body), 16)).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['never settles', () => new Promise<void>(() => {})],
    // An unhandled rejection here would fail the run.
    ['rejects', () => Promise.reject(new Error('cancel failed'))],
  ])('refuses without waiting when cancel() %s', async (_label, cancel) => {
    const body = streamOf([new Uint8Array(32)], { cancel });
    await expect(readBoundedJson(requestOf(body), 16)).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it('refuses on the declared length alone, without reading', async () => {
    const pull = vi.fn();
    const body = streamOf([], { pull });
    await expect(readBoundedJson(requestOf(body, '17'), 16)).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(pull).not.toHaveBeenCalled();
  });

  it.each(['-1', '1.5', '0x10', '10abc', '', '5, 5'])(
    'refuses Content-Length %j without reading',
    async (declared) => {
      const pull = vi.fn();
      const body = streamOf([], { pull });
      await expect(readBoundedJson(requestOf(body, declared), 16)).rejects.toBeInstanceOf(BadRequestError);
      expect(pull).not.toHaveBeenCalled();
    },
  );

  it('joins a multibyte character split across chunks', async () => {
    const bytes = encoder.encode('"é😀"');
    const body = streamOf([bytes.slice(0, 2), bytes.slice(2, 5), bytes.slice(5)]);
    await expect(readBoundedJson(requestOf(body), 64)).resolves.toBe('é😀');
  });

  it('ignores a byte order mark', async () => {
    await expect(readBoundedJson(requestFor('\uFEFF{"a":1}'), 64)).resolves.toEqual({ a: 1 });
  });

  it.each([
    ['a null body', requestOf(null)],
    ['an empty body', requestOf(streamOf([]))],
    ['invalid JSON', requestFor('{"a":')],
  ])('answers BadRequestError to %s', async (_label, request) => {
    await expect(readBoundedJson(request, 64)).rejects.toBeInstanceOf(BadRequestError);
  });

  it('answers BadRequestError when the stream errors', async () => {
    const body = streamOf([], { pull: (controller) => controller.error(new Error('connection reset')) });
    await expect(readBoundedJson(requestOf(body), 64)).rejects.toBeInstanceOf(BadRequestError);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects an invalid cap (%s) as a programming error', async (cap) => {
    const failure = readBoundedJson(requestFor('{}'), cap);
    await expect(failure).rejects.toThrow('JSON body cap');
    await expect(failure).rejects.not.toBeInstanceOf(BadRequestError);
  });
});
