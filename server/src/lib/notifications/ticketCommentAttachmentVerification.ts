import { createHmac, randomInt, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { AttachmentLinkClaims } from '@shared/lib/ticketCommentAttachmentToken';

const digest = (secret: string, value: string) => createHmac('sha256', secret).update(`attachment-verification:v1:${value}`).digest('hex');
const matches = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

interface ChallengeDigests {
  tokenHash: string;
  browserHash: (browser: string) => string;
  codeHash: (code: string) => string;
}

/**
 * How a challenge row is keyed and bound, current scheme first. Hashes now carry the address being
 * verified, because one link serves everyone in the message's audience. A code issued before that
 * hashed the token alone: those rows stay redeemable for the link's own recipient until they
 * expire, so a release never strands a code already sitting in someone's inbox.
 */
function challengeDigests(secret: string, token: string, address: string, includeLegacy: boolean): ChallengeDigests[] {
  const current: ChallengeDigests = {
    tokenHash: digest(secret, `${token}:${address}`),
    browserHash: browser => digest(secret, `${browser}:${address}`),
    codeHash: code => digest(secret, `${token}:${address}:${code}`),
  };
  if (!includeLegacy) return [current];
  return [current, {
    tokenHash: digest(secret, token),
    browserHash: browser => digest(secret, browser),
    codeHash: code => digest(secret, `${token}:${code}`),
  }];
}

/**
 * No code is stored in plaintext; throttle by signed link and bind to this browser and to the one
 * address being verified. A link addressed to the `To` recipient can also be redeemed by anyone
 * else in that message's audience (a Cc'd person, a watcher), each with their own challenge row.
 * The caller may name the browser nonce to bind — the one it hands back to the same browser either
 * way — so that whether a code was issued at all is not readable from the cookie.
 */
export async function issueAttachmentChallenge(db: Knex, claims: AttachmentLinkClaims, token: string, secret: string,
  send: (code: string) => Promise<void>, now = Date.now(), address = claims.recipient,
  browser = randomBytes(32).toString('base64url')) {
  const code = String(randomInt(100000, 1000000));
  const [scheme] = challengeDigests(secret, token, address, false);
  const key = { tenant: claims.tenant, token_hash: scheme.tokenHash };
  const issued = await withTransaction(db, async trx => {
    const table = () => tenantDb(trx, claims.tenant).table('ticket_comment_attachment_challenges');
    const data = { ...key, browser_hash: scheme.browserHash(browser), code_hash: scheme.codeHash(code),
      attempts: 0, expires_at: new Date(Math.min(claims.expiresAt, now + 10 * 60_000)), sent_at: new Date(now), consumed_at: null };
    const inserted = await table().insert(data).onConflict(['tenant', 'token_hash']).ignore().returning('token_hash');
    if (inserted.length) return true;
    return Boolean(await table().where(key).where('sent_at', '<=', new Date(now - 60_000)).update(data));
  });
  if (!issued || claims.expiresAt <= now) throw new Error('Please wait one minute before requesting another code.');
  await send(code);
  return browser;
}

export async function redeemAttachmentChallenge(db: Knex, claims: AttachmentLinkClaims, token: string, secret: string, browser: string, code: string, now = Date.now(), address = claims.recipient) {
  if (!browser || !/^\d{6}$/.test(code) || claims.expiresAt <= now) return false;
  return withTransaction(db, async trx => {
    const table = () => tenantDb(trx, claims.tenant).table('ticket_comment_attachment_challenges');
    for (const scheme of challengeDigests(secret, token, address, address === claims.recipient)) {
      const key = { token_hash: scheme.tokenHash };
      const row = await table().where(key).forUpdate().first();
      if (!row) continue;
      if (row.consumed_at || row.attempts >= 5 || new Date(row.expires_at).getTime() <= now ||
        !matches(row.browser_hash, scheme.browserHash(browser))) return false;
      const valid = matches(row.code_hash, scheme.codeHash(code));
      await table().where(key).update({ attempts: row.attempts + 1, ...(valid ? { consumed_at: new Date(now) } : {}) });
      return valid;
    }
    return false;
  });
}
