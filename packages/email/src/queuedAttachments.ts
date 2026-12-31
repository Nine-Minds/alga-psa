/**
 * Both Redis-backed email queues persist their send params with `JSON.stringify` and read
 * them back with `JSON.parse`. That round-trip turns an attachment's `Buffer` content into
 * the plain object `{ type: 'Buffer', data: [...] }`, which no longer behaves like a Buffer:
 * nodemailer refuses the part outright ("chunk argument must be ... Received an instance of
 * Object") so the retried message is dropped, and Resend base64-encodes the literal string
 * `[object Object]` so it arrives corrupt. Microsoft Graph happens to survive because
 * `Buffer.from` understands the shape.
 *
 * Restoring the Buffer when an entry is read keeps every provider on the same footing. The
 * shape is unambiguous — `JSON.parse` only produces it for a serialized Buffer — so reviving
 * is safe for string content and for entries written before this existed.
 */

interface SerializedBuffer {
  type: 'Buffer';
  data: number[];
}

function isSerializedBuffer(value: unknown): value is SerializedBuffer {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as SerializedBuffer).type === 'Buffer' &&
    Array.isArray((value as SerializedBuffer).data)
  );
}

/**
 * Revive JSON-serialized Buffers in an attachment list read back out of a queue.
 * Returns the same array instance when there is nothing to revive.
 */
export function reviveQueuedAttachments<T extends { content?: unknown }>(
  attachments: T[] | undefined
): T[] | undefined {
  if (!attachments?.length || !attachments.some((attachment) => isSerializedBuffer(attachment?.content))) {
    return attachments;
  }

  return attachments.map((attachment) =>
    isSerializedBuffer(attachment?.content)
      ? { ...attachment, content: Buffer.from(attachment.content.data) }
      : attachment
  );
}

/**
 * Revive JSON-serialized attachment Buffers on a queued send-params object.
 * Returns the same params instance when there is nothing to revive.
 */
export function reviveQueuedAttachmentParams<T extends { attachments?: Array<{ content?: unknown }> }>(
  params: T
): T {
  const revived = reviveQueuedAttachments(params?.attachments);
  return revived === params?.attachments ? params : { ...params, attachments: revived };
}
