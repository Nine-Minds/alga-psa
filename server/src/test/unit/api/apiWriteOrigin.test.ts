import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getWriteOrigin } from '@alga-psa/db/writeOrigin';
import { apiWriteOrigin, runWithApiContext } from '@/lib/api/middleware/apiWriteOrigin';

const human = { user_id: 'user-1', user_type: 'internal' };
const robot = { user_id: 'robot-1', user_type: 'service' };

describe('apiWriteOrigin', () => {
  it.each([
    ['a user\'s key', { apiKeyId: 'key-1', user: human }, { kind: 'api_key', id: 'key-1' }],
    ['a service principal', { apiKeyId: 'key-1', user: robot, principal: { kind: 'service', userId: 'robot-1' } }, { kind: 'service_principal', id: 'robot-1' }],
    ['a service principal acting for a user', { apiKeyId: 'key-1', user: human, principal: { kind: 'service', userId: 'robot-1' }, viaPrincipalUserId: 'robot-1' }, { kind: 'service_principal', id: 'robot-1' }],
    ['a service user without the principal details', { apiKeyId: 'key-1', user: robot }, { kind: 'service_principal', id: 'robot-1' }],
    ['the store\'s own key', { kind: 'system', user: human }, { kind: 'system' }],
  ])('identifies %s', (_label, context, origin) => {
    expect(apiWriteOrigin(context as any)).toEqual(origin);
  });

  it('is in place while the handler runs, and only then', async () => {
    const seen = await runWithApiContext({ tenant: 'tenant-1', apiKeyId: 'key-1', user: human } as any, async () => getWriteOrigin());
    expect(seen).toEqual({ kind: 'api_key', id: 'key-1' });
    expect(getWriteOrigin()).toBeUndefined();
  });

  // A handler that only sets the tenant writes with an unknown origin, and nothing else would show it.
  it('is set by every API controller', () => {
    const directory = path.resolve(__dirname, '../../../lib/api/controllers');
    const files = (readdirSync(directory, { recursive: true }) as string[]).filter((file) => /\.ts$/.test(file) && !/\.test\.ts$/.test(file));
    expect(files.length).toBeGreaterThan(30);
    const bare = files.filter((file) => /\brunWithTenant\s*\(/.test(readFileSync(path.join(directory, file), 'utf8')));
    expect(bare).toEqual([]);
  });
});
