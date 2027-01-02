/**
 * The client-scope predicates on the Hudu mapping lists, against the REAL local
 * dev DB: a narrowed contact list and its total must come from the same SQL, and
 * a realm-scoped KB list must keep the central KB while dropping another
 * client's realm.
 *
 * The kernel itself is not under test here (the gate each action applies is
 * unit-covered in huduMappingScope.test.ts). What this pins is the SQL the two
 * query helpers build once a narrowing is handed to them — an invalid alias or a
 * predicate the count forgets would be invisible to a mocked test.
 *
 * Fixtures: a random-uuid tenant with two clients, one contact each, two
 * documents; everything deleted in afterAll.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  countHuduContactMappingRows,
  getHuduContactMappingRows,
} from '../../lib/integrations/hudu/contactMapping';
import {
  countHuduKbMappingRows,
  getHuduKbMappingRows,
  HUDU_KB_GLOBAL_REALM,
} from '../../lib/integrations/hudu/kbMapping';
import { HUDU_MAPPING_TABLE } from '../../lib/integrations/hudu/contracts';
import { audienceColumns } from '@alga-psa/types';

const repoRoot = path.resolve(process.cwd(), '..', '..');

function readPostgresPassword(): string {
  try {
    return fs.readFileSync(path.join(repoRoot, 'secrets', 'postgres_password'), 'utf8').trim();
  } catch {
    return process.env.DB_PASSWORD_ADMIN || 'postpass123';
  }
}

const REALM_A = '401';
const REALM_B = '902';

let db: Knex;
let tenantId: string;
let clientA: string;
let clientB: string;
let contactA: string;
let contactB: string;
let documentA: string;
let documentB: string;

describe('hudu mapping client scope — DB integration', () => {
  const HOOK_TIMEOUT = 60_000;

  beforeAll(async () => {
    db = knexFactory({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || 'localhost',
        port: parseInt(process.env.DB_PORT || '5432', 10),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: readPostgresPassword(),
        database: process.env.HUDU_TEST_DB_NAME || 'server',
      },
      pool: { min: 1, max: 1 },
    });

    await db.raw('select 1');
    await db.raw("select pg_advisory_lock(hashtext('hudu-db-integration-tests'))");

    tenantId = randomUUID();
    await db('tenants').insert({
      tenant: tenantId,
      client_name: 'Hudu Scope Test Tenant',
      email: `hudu-scope-${tenantId}@example.test`,
    });

    const clients = await db('clients')
      .insert([
        { tenant: tenantId, client_name: 'Scope Client A' },
        { tenant: tenantId, client_name: 'Scope Client B' },
      ])
      .returning(['client_id', 'client_name']);
    clientA = clients.find((c: any) => c.client_name === 'Scope Client A').client_id;
    clientB = clients.find((c: any) => c.client_name === 'Scope Client B').client_id;

    const contacts = await db('contacts')
      .insert([
        { tenant: tenantId, client_id: clientA, full_name: 'Ada Scope', email: 'ada@example.test' },
        { tenant: tenantId, client_id: clientB, full_name: 'Bo Scope', email: 'bo@example.test' },
      ])
      .returning(['contact_name_id', 'full_name']);
    contactA = contacts.find((c: any) => c.full_name === 'Ada Scope').contact_name_id;
    contactB = contacts.find((c: any) => c.full_name === 'Bo Scope').contact_name_id;

    const [author] = await db('users')
      .insert({
        tenant: tenantId,
        email: `hudu-scope-author-${tenantId}@example.test`,
        username: `hudu-scope-author-${tenantId}`,
        hashed_password: 'not-a-real-hash',
        user_type: 'internal',
      })
      .returning(['user_id']);

    const documents = await db('documents')
      .insert([
        {
          tenant: tenantId,
          document_name: 'Scope Doc A',
          order_number: 0,
          user_id: author.user_id,
          created_by: author.user_id,
          ...audienceColumns('organization_private'),
        },
        {
          tenant: tenantId,
          document_name: 'Scope Doc B',
          order_number: 0,
          user_id: author.user_id,
          created_by: author.user_id,
          ...audienceColumns('organization_private'),
        },
      ])
      .returning(['document_id', 'document_name']);
    documentA = documents.find((d: any) => d.document_name === 'Scope Doc A').document_id;
    documentB = documents.find((d: any) => d.document_name === 'Scope Doc B').document_id;
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (db && tenantId) {
      await db(HUDU_MAPPING_TABLE).where({ tenant: tenantId }).del().catch(() => undefined);
      await db('documents').where({ tenant: tenantId }).del().catch(() => undefined);
      await db('users').where({ tenant: tenantId }).del().catch(() => undefined);
      await db('contacts').where({ tenant: tenantId }).del().catch(() => undefined);
      await db('clients').where({ tenant: tenantId }).del().catch(() => undefined);
      await db('tenants').where({ tenant: tenantId }).del().catch(() => undefined);
    }
    await db?.raw('select pg_advisory_unlock_all()').catch(() => undefined);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    await db(HUDU_MAPPING_TABLE).where({ tenant: tenantId }).del();
  });

  /** What the kernel's contact narrowing compiles to for a one-client portfolio. */
  const narrowToClientA = {
    apply: <T extends Knex.QueryBuilder>(query: T): T => query.andWhere('c.client_id', clientA) as T,
  };

  it('narrows a contact mapping list and its total with the same predicate', async () => {
    await db(HUDU_MAPPING_TABLE).insert([
      {
        tenant: tenantId,
        integration_type: 'hudu',
        alga_entity_type: 'contact',
        alga_entity_id: contactA,
        external_entity_id: '11',
        external_realm_id: REALM_A,
      },
      {
        tenant: tenantId,
        integration_type: 'hudu',
        alga_entity_type: 'contact',
        alga_entity_id: contactB,
        external_entity_id: '22',
        external_realm_id: REALM_B,
      },
    ]);

    const all = await getHuduContactMappingRows(db, tenantId, { limit: 50 });
    expect(all).toHaveLength(2);
    expect(await countHuduContactMappingRows(db, tenantId)).toBe(2);

    const narrowed = await getHuduContactMappingRows(db, tenantId, {
      limit: 50,
      narrowing: narrowToClientA,
    });
    expect(narrowed.map((row) => row.alga_entity_id)).toEqual([contactA]);
    expect(narrowed[0].contact_email).toBe('ada@example.test');
    expect(
      await countHuduContactMappingRows(db, tenantId, { narrowing: narrowToClientA })
    ).toBe(1);
  });

  it('keeps the central KB and drops another client’s realm', async () => {
    await db(HUDU_MAPPING_TABLE).insert([
      {
        tenant: tenantId,
        integration_type: 'hudu',
        alga_entity_type: 'document',
        alga_entity_id: documentA,
        external_entity_id: '71',
        external_realm_id: REALM_A,
      },
      {
        tenant: tenantId,
        integration_type: 'hudu',
        alga_entity_type: 'document',
        alga_entity_id: documentB,
        external_entity_id: '72',
        external_realm_id: REALM_B,
      },
      {
        tenant: tenantId,
        integration_type: 'hudu',
        alga_entity_type: 'document',
        alga_entity_id: documentA,
        external_entity_id: '73',
        external_realm_id: HUDU_KB_GLOBAL_REALM,
      },
    ]);

    expect(await countHuduKbMappingRows(db, tenantId)).toBe(3);

    const scoped = await getHuduKbMappingRows(db, tenantId, {
      limit: 50,
      scopedRealms: [REALM_A],
    });
    expect(scoped.map((row) => row.external_entity_id).sort()).toEqual(['71', '73']);
    expect(await countHuduKbMappingRows(db, tenantId, { scopedRealms: [REALM_A] })).toBe(2);

    // A portfolio with no mapped Hudu company still sees the central KB only.
    const centralOnly = await getHuduKbMappingRows(db, tenantId, { limit: 50, scopedRealms: [] });
    expect(centralOnly.map((row) => row.external_entity_id)).toEqual(['73']);
    expect(await countHuduKbMappingRows(db, tenantId, { scopedRealms: [] })).toBe(1);
  });
});
