import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';

/**
 * Mechanism C (atomic single-use consume): F003/F021/F034/F035, tests T009 + T010.
 *
 * Self-contained: creates a throwaway database on the local Postgres, applies only the tables
 * these consumers need, and races each consumer over TWO INDEPENDENT connection pools
 * (alternating per call) so the winner is decided by Postgres row locks, not by a shared pool.
 */
let admin: Knex;
let poolA: Knex;
let poolB: Knex;
let dbName: string;
let turn = 0;
const pick = () => (turn++ % 2 === 0 ? poolA : poolB);

vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => pick()) }));

import { claimSingleUse } from '@alga-psa/db/atomicConsume';
import { upsertGrant, issueAuthCode, consumeAuthCode, issueRefreshToken, rotateRefreshToken, isGrantActive, OAuthGrantError } from '@ee/lib/mcp/oauth/grants';
import {
  consumePortalDomainOtt,
  __setPortalDomainOttConnectionFactoryForTests,
} from '../../../../../packages/auth/src/lib/PortalDomainSessionToken';

const tenant = uuidv4();
const domainId = uuidv4();
const userId = uuidv4();
const clientId = 'https://claude.ai/.well-known/oauth-client';
const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
const s256 = (v: string) => crypto.createHash('sha256').update(v).digest('base64url');
const sha = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
const RACERS = 8;

function connect(database: string): Knex {
  const password = fs.readFileSync(path.resolve(__dirname, '../../../../../secrets/postgres_password'), 'utf8').trim();
  return knexFactory({
    client: 'pg',
    connection: { host: '127.0.0.1', port: 5432, user: 'postgres', password, database },
    pool: { min: 0, max: 6 },
  });
}

beforeAll(async () => {
  dbName = `alga_singleuse_${crypto.randomBytes(4).toString('hex')}`;
  admin = connect('postgres');
  await admin.raw(`CREATE DATABASE ${dbName}`);
  poolA = connect(dbName);
  poolB = connect(dbName);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  await require('../../../migrations/20260627170000_create_mcp_oauth.cjs').up(poolA);
  await poolA.raw(`
    CREATE TABLE portal_domain_session_otts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant uuid NOT NULL, portal_domain_id uuid NOT NULL, user_id uuid NOT NULL,
      token_hash varchar(64) NOT NULL UNIQUE,
      expires_at timestamptz NOT NULL, consumed_at timestamptz,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now())`);
  __setPortalDomainOttConnectionFactoryForTests(async () => pick());
}, 120_000);

afterAll(async () => {
  __setPortalDomainOttConnectionFactoryForTests(null);
  await poolA?.destroy();
  await poolB?.destroy();
  if (admin) {
    await admin.raw(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.destroy();
  }
}, 60_000);

async function insertOtt(token: string, expiresInSec: number, portal = domainId) {
  await poolA('portal_domain_session_otts').insert({
    tenant, portal_domain_id: portal, user_id: userId, token_hash: sha(token),
    expires_at: new Date(Date.now() + expiresInSec * 1000),
  });
}

describe('claimSingleUse helper', () => {
  it('claims exactly once under concurrent independent connections', async () => {
    const token = 'helper-' + crypto.randomBytes(8).toString('hex');
    await insertOtt(token, 60);
    const results = await Promise.all(
      Array.from({ length: RACERS }, (_, i) =>
        claimSingleUse((i % 2 ? poolA : poolB)('portal_domain_session_otts').where({ token_hash: sha(token) })),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe('portal-domain OTT (F021, T009)', () => {
  it('only one of N concurrent consumers succeeds', async () => {
    const token = 'ott-' + crypto.randomBytes(8).toString('hex');
    await insertOtt(token, 60);
    const results = await Promise.all(
      Array.from({ length: RACERS }, () => consumePortalDomainOtt({ tenant, portalDomainId: domainId, token })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const row = await poolA('portal_domain_session_otts').where({ token_hash: sha(token) }).first();
    expect(row.consumed_at).not.toBeNull();
  });

  it('rejects expired and wrong-domain tokens', async () => {
    const expired = 'ott-exp-' + crypto.randomBytes(6).toString('hex');
    await insertOtt(expired, -5);
    expect(await consumePortalDomainOtt({ tenant, portalDomainId: domainId, token: expired })).toBeNull();

    const other = 'ott-dom-' + crypto.randomBytes(6).toString('hex');
    await insertOtt(other, 60);
    expect(await consumePortalDomainOtt({ tenant, portalDomainId: uuidv4(), token: other })).toBeNull();
    // still redeemable on the right domain
    expect(await consumePortalDomainOtt({ tenant, portalDomainId: domainId, token: other })).not.toBeNull();
  });
});

describe('MCP authorization code (F034, T010)', () => {
  it('only one concurrent exchange gets the grant; the loser revokes it', async () => {
    const verifier = 'v'.repeat(64);
    const grantId = await upsertGrant({ tenant, userId: uuidv4(), clientId });
    const code = await issueAuthCode({ grantId, tenant, userId, clientId, redirectUri, codeChallenge: s256(verifier) });
    const settled = await Promise.allSettled(
      Array.from({ length: RACERS }, () => consumeAuthCode({ code, redirectUri, clientId, codeVerifier: verifier })),
    );
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    for (const s of settled.filter((x) => x.status === 'rejected')) {
      expect((s as PromiseRejectedResult).reason).toBeInstanceOf(OAuthGrantError);
    }
    expect(await isGrantActive(grantId)).toBe(false);
  });
});

describe('MCP refresh rotation (F035, T010)', () => {
  it('concurrent rotation of one token yields exactly one successor', async () => {
    const grantId = await upsertGrant({ tenant, userId: uuidv4(), clientId });
    const original = await issueRefreshToken(grantId, tenant);
    const settled = await Promise.allSettled(Array.from({ length: RACERS }, () => rotateRefreshToken(original)));
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(await isGrantActive(grantId)).toBe(false);
  });
});
