/**
 * Reads a JSON request body without buffering or parsing more than `maxBytes` of it.
 */
import { assertValidCap } from '@alga-psa/storage/ingest/bufferedCap';
import { BadRequestError, PayloadTooLargeError } from '../middleware/apiErrors';

const NOT_JSON = 'Request body must be JSON';

function tooLarge(maxBytes: number): PayloadTooLargeError {
  return new PayloadTooLargeError('Request body is too large', { limit: maxBytes });
}

/** The body's bytes, refusing as soon as the running total passes `maxBytes`. */
async function readBytes(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw new BadRequestError(NOT_JSON);
      });
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // Not awaited: a source may never settle its cancel, and the refusal must not wait on it.
        reader.cancel().catch(() => {});
        throw tooLarge(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * The parsed JSON value of the request body.
 *
 * Throws `PayloadTooLargeError` when the declared or actual size is over `maxBytes`, and
 * `BadRequestError` for a malformed `Content-Length` or a body that cannot be read or parsed.
 * A missing `Content-Length` is accepted: the byte count is the limit.
 */
export async function readBoundedJson(
  request: Pick<Request, 'headers' | 'body'>,
  maxBytes: number,
): Promise<unknown> {
  assertValidCap(maxBytes, 'JSON body cap');

  const declared = request.headers.get('content-length');
  if (declared !== null) {
    if (!/^\d+$/.test(declared.trim())) throw new BadRequestError('Invalid Content-Length header');
    if (Number(declared) > maxBytes) throw tooLarge(maxBytes);
  }

  // The default decoder treats a BOM and invalid bytes as `request.json()` does.
  const text = new TextDecoder().decode(await readBytes(request.body, maxBytes));
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequestError(NOT_JSON);
  }
}
