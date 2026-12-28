import { readServiceSecret } from '@shared/lib/serviceSecret';
import { createHash, timingSafeEqual } from 'node:crypto';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const digest = (value: string) => createHash('sha256').update(value).digest();

export function hasCollabServiceCredential(request: Request): boolean {
  const expected = readServiceSecret('COLLAB_PERSIST_API_KEY');
  const presented = request.headers.get('x-api-key');
  return Boolean(expected && expected !== 'alga-collab-persist-dev' && !expected.startsWith('local-') && presented &&
    timingSafeEqual(digest(expected), digest(presented)));
}

export function isCollabId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}
