/** Opaque, query-bound position for bounded calendar occurrence reads. */
export interface ScheduleReadPosition { entryId: string; occurrenceStart?: number }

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

export function createScheduleReadCursor(scope: unknown, position: ScheduleReadPosition): string {
  return encodeBase64Url(JSON.stringify({ v: VERSION, scope, ...position }));
}

export function readScheduleReadCursor(cursor: string | undefined, scope: unknown): ScheduleReadPosition | null {
  if (cursor === undefined) return null;
  if (cursor.length > MAX_CURSOR_LENGTH) throw new Error('Invalid schedule continuation cursor.');
  try {
    const decoded = JSON.parse(decodeBase64Url(cursor));
    if (!decoded || decoded.v !== VERSION || JSON.stringify(decoded.scope) !== JSON.stringify(scope) ||
      typeof decoded.entryId !== 'string' || !isScheduleReadUuid(decoded.entryId) ||
      (decoded.occurrenceStart !== undefined && (!Number.isSafeInteger(decoded.occurrenceStart) || decoded.occurrenceStart < 0))) {
      throw new Error();
    }
    return { entryId: decoded.entryId, ...(decoded.occurrenceStart !== undefined ? { occurrenceStart: decoded.occurrenceStart } : {}) };
  } catch {
    throw new Error('Invalid or mismatched schedule continuation cursor.');
  }
}
