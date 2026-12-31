import { createHash } from 'node:crypto';

/** Opaque, query-bound position for bounded calendar occurrence reads. */
export interface ScheduleReadPosition { entryId: string; occurrenceStart?: number; resumeCandidate?: boolean }

const VERSION = 1;
const MAX_CURSOR_LENGTH = 2048;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isScheduleReadUuid(value: string): boolean { return UUID.test(value); }

function encodeBase64Url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function decodeBase64Url(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf8');
}

export function createScheduleReadCursor(scope: unknown, position: ScheduleReadPosition, context?: unknown): string {
  const query = createHash('sha256').update(JSON.stringify(context === undefined ? scope : [scope, context])).digest('base64url');
  return encodeBase64Url(JSON.stringify({ v: VERSION, q: query, ...position, ...(context === undefined ? {} : { c: context }) }));
}

/** Read untrusted compact context; callers must still validate the cursor against its query scope. */
export function readScheduleReadCursorContext(cursor: string | undefined): unknown {
  if (cursor === undefined) return undefined;
  if (cursor.length > MAX_CURSOR_LENGTH) throw new Error('Invalid schedule continuation cursor.');
  try {
    const decoded = JSON.parse(decodeBase64Url(cursor));
    if (!decoded || decoded.v !== VERSION || typeof decoded.q !== 'string') throw new Error();
    return decoded.c;
  } catch {
    throw new Error('Invalid schedule continuation cursor.');
  }
}

export function readScheduleReadCursor(cursor: string | undefined, scope: unknown): ScheduleReadPosition | null {
  if (cursor === undefined) return null;
  if (cursor.length > MAX_CURSOR_LENGTH) throw new Error('Invalid schedule continuation cursor.');
  try {
    const decoded = JSON.parse(decodeBase64Url(cursor));
    const query = createHash('sha256').update(JSON.stringify(decoded.c === undefined ? scope : [scope, decoded.c])).digest('base64url');
    if (!decoded || decoded.v !== VERSION || decoded.q !== query ||
      typeof decoded.entryId !== 'string' || !isScheduleReadUuid(decoded.entryId) ||
      (decoded.resumeCandidate !== undefined && typeof decoded.resumeCandidate !== 'boolean') ||
      (decoded.occurrenceStart !== undefined && (!Number.isSafeInteger(decoded.occurrenceStart) ||
        Math.abs(decoded.occurrenceStart) > 8.64e15 || !Number.isFinite(new Date(decoded.occurrenceStart).getTime())))) {
      throw new Error();
    }
    return { entryId: decoded.entryId, ...(decoded.occurrenceStart !== undefined ? { occurrenceStart: decoded.occurrenceStart } : {}),
      ...(decoded.resumeCandidate !== undefined ? { resumeCandidate: decoded.resumeCandidate } : {}) };
  } catch {
    throw new Error('Invalid or mismatched schedule continuation cursor.');
  }
}
