import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerConversationInboundAtBoot } from './conversationInboundBoot';

const m = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: m.info } }));

// The same location the boot module resolves its EE entry to.
const entryPath = path.resolve(__dirname, '../../../ee/packages/email-conversations/src/registration.js');

// The shape Node's ESM loader gives a module it cannot find.
function moduleNotFound(missing: string) {
  return Object.assign(new Error(`Cannot find module '${missing}' imported from ${__filename}`), {
    code: 'ERR_MODULE_NOT_FOUND',
    url: pathToFileURL(missing).href,
  });
}

describe('email-service conversation inbound boot', () => {
  beforeEach(() => m.info.mockClear());
  afterEach(() => vi.unstubAllEnvs());

  it.each(['enterprise', 'ee', 'Enterprise'])('names the EE image when the entry is missing (EDITION=%s)', async (edition) => {
    vi.stubEnv('EDITION', edition);
    const load = vi.fn().mockRejectedValue(moduleNotFound(entryPath));
    await expect(registerConversationInboundAtBoot(load)).rejects.toThrow(/email-service-ee/);
    expect(m.info).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing nested module', moduleNotFound(path.join(path.dirname(entryPath), 'inbound.js'))],
    ['a missing package', Object.assign(new Error("Cannot find package 'knex'"), { code: 'ERR_MODULE_NOT_FOUND' })],
    ['an evaluation failure', new TypeError('boom')],
  ])('rethrows %s unchanged', async (_label, failure) => {
    vi.stubEnv('EDITION', 'enterprise');
    await expect(registerConversationInboundAtBoot(() => Promise.reject(failure))).rejects.toBe(failure);
  });

  it('registers once and logs it', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    const register = vi.fn();
    await registerConversationInboundAtBoot(async () => ({ registerEmailConversationInboundRuntime: register }));
    expect(register).toHaveBeenCalledTimes(1);
    expect(m.info).toHaveBeenCalledWith('[IMAP] Enterprise email-conversation inbound matcher registered');
  });

  it.each(['community', ''])('loads nothing under EDITION=%j', async (edition) => {
    vi.stubEnv('EDITION', edition);
    const load = vi.fn();
    await registerConversationInboundAtBoot(load);
    expect(load).not.toHaveBeenCalled();
  });
});
