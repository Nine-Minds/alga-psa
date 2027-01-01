import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

/**
 * One-time token consumption against a real Postgres: two overlapping consumes of the same
 * token give exactly one success.
 *
 * Run (from server/), with its own scratch database:
 *   TEST_DB_NAME=alga_ott_consume_test DB_HOST=127.0.0.1 DB_PORT=5474 REQUIRE_DB=1 \
 *     npx vitest run src/test/integration/portalDomainSessionToken.consume.integration.test.ts
 */

vi.unmock('@alga-psa/auth');
vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: stub, logger: stub };
});

const describeDb = await describeWithDb();

describeDb('portal domain session token: consume (real Postgres)', () => {
  let db: Knex;
  let issuePortalDomainOtt: typeof import('../../../../packages/auth/src/lib/PortalDomainSessionToken').issuePortalDomainOtt;
  let consumePortalDomainOtt: typeof import('../../../../packages/auth/src/lib/PortalDomainSessionToken').consumePortalDomainOtt;
  let setConnectionFactory: typeof import('../../../../packages/auth/src/lib/PortalDomainSessionToken').__setPortalDomainOttConnectionFactoryForTests;

  const suffix = uuidv4().slice(0, 8);
  const domain = `consume-${suffix}.handoff.test`;
  let tenant: string;
  let userId: string;
  let portalDomainId: string;

  beforeAll(async () => {
    db = await createTestDbConnection();
    ({
      issuePortalDomainOtt,
      consumePortalDomainOtt,
      __setPortalDomainOttConnectionFactoryForTests: setConnectionFactory,
    } = await import('../../../../packages/auth/src/lib/PortalDomainSessionToken'));
    setConnectionFactory(async () => db);

    tenant = await createTenant(db, `Consume ${suffix}`);
    userId = await createUser(db, tenant, { user_type: 'internal' });
    const [row] = await tenantDb(db, tenant).table('portal_domains').insert({
      tenant,
      domain,
      canonical_host: `${tenant.slice(0, 8)}.canonical.alga.test`,
      surface: 'both',
      status: 'active',
      verification_details: {},
    }).returning('id');
    portalDomainId = row.id;
  }, 600_000);

  afterAll(async () => {
    setConnectionFactory(null);
    await db?.destroy();
  });

  const issue = () => issuePortalDomainOtt({
    tenant,
    portalDomainId,
    userId,
    targetDomain: domain,
    surface: 'msp',
    issuedFromHost: 'canonical.alga.test',
    returnPath: '/msp/dashboard',
  });

  it('consumes once when two consumes of one token overlap', async () => {
    for (let round = 0; round < 5; round++) {
      const { token } = await issue();
      const results = await Promise.all([
        consumePortalDomainOtt({ tenant, portalDomainId, token }),
        consumePortalDomainOtt({ tenant, portalDomainId, token }),
      ]);
      expect(results.filter((result) => result !== null)).toHaveLength(1);
    }
  });

  it('rejects a second consume of the same token', async () => {
    const { token } = await issue();
    expect(await consumePortalDomainOtt({ tenant, portalDomainId, token })).not.toBeNull();
    expect(await consumePortalDomainOtt({ tenant, portalDomainId, token })).toBeNull();
  });
});
