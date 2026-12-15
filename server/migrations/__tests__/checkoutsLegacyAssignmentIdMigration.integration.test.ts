/**
 * S35 repair (F071): checkouts.legacy_assignment_id migration.
 * S1 parity rows link by checkout_id = assignment_id; post-S1 dual-written rows link on
 * (asset, contact, assigned_at = checked_out_at) only when 1:1 both ways; ambiguous and ledger-only rows stay NULL;
 * re-running is a no-op.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const migration = require(path.resolve(__dirname, '../20261214140000_add_checkouts_legacy_assignment_id.cjs'));

describe('checkouts.legacy_assignment_id migration', () => {
  let db: Knex;
  const tenant = randomUUID();
  const clientId = randomUUID();
  const contactId = randomUUID();
  const [s1Asset, postAsset, ambigLegacyAsset, ambigCheckoutAsset, ledgerOnlyAsset] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [s1Asset2, postAsset2] = [randomUUID(), randomUUID()];
  const s1Id = randomUUID();
  const s1Id2 = randomUUID();
  const postAssignment = randomUUID();
  const postCheckout = randomUUID();
  const postAssignment2 = randomUUID();
  const postCheckout2 = randomUUID();
  const [ambigA1, ambigA2] = [randomUUID(), randomUUID()];
  const ambigCheckout1 = randomUUID();
  const [ambigB1, ambigB2] = [randomUUID(), randomUUID()];
  const ambigLegacyOnly = randomUUID();
  const ledgerOnly = randomUUID();
  const at = new Date('2026-05-01T10:00:00.000Z');
  const at2 = new Date('2026-06-01T10:00:00.000Z');

  const defaultBatchSize = migration.BATCH_SIZE;

  const link = async () =>
    Object.fromEntries((await db('checkouts').where({ tenant }).select('checkout_id', 'legacy_assignment_id')).map((r: any) => [r.checkout_id, r.legacy_assignment_id]));

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ databaseName: 'checkouts_legacy_assignment_migration_test', runSeeds: false });
    await migration.down(db);

    await db('tenants').insert({ tenant, client_name: 'Legacy Assignment MSP', email: `la-${tenant}@example.com` });
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'Owner Client' });
    await db('contacts').insert({ tenant, contact_name_id: contactId, full_name: 'Jane', client_id: clientId });
    await db('assets').insert([s1Asset, postAsset, ambigLegacyAsset, ambigCheckoutAsset, ledgerOnlyAsset, s1Asset2, postAsset2].map((id) => ({
      tenant, asset_id: id, asset_tag: `TAG-${id.slice(0, 8)}`, name: `Asset ${id.slice(0, 4)}`, status: 'active', client_id: clientId,
    })));
    const assignment = (assignment_id: string, asset_id: string, assigned_at: Date) => ({
      tenant, assignment_id, asset_id, contact_name_id: contactId, assigned_at, source: 'manual',
    });
    await db('asset_assignments').insert([
      assignment(s1Id, s1Asset, at),
      assignment(s1Id2, s1Asset2, at),
      assignment(postAssignment2, postAsset2, at2),
      assignment(postAssignment, postAsset, at),
      assignment(ambigA1, ambigLegacyAsset, at),
      assignment(ambigA2, ambigLegacyAsset, at),
      assignment(ambigB1, ambigCheckoutAsset, at),
      assignment(ambigLegacyOnly, ambigLegacyAsset, at2),
    ]);
    const checkout = (checkout_id: string, item_id: string, checked_out_at: Date) => ({
      tenant, checkout_id, item_kind: 'asset', item_id, quantity: 1, holder_kind: 'contact', holder_id: contactId, client_id: clientId,
      checked_out_at, source: 'manual', state: 'closed', checked_in_at: new Date('2026-12-01T00:00:00.000Z'),
    });
    await db('checkouts').insert([
      checkout(s1Id, s1Asset, at), // S1 backfill: checkout_id = assignment_id
      checkout(s1Id2, s1Asset2, at),
      checkout(postCheckout2, postAsset2, at2),
      checkout(postCheckout, postAsset, at), // dual-written after S1: different checkout_id
      checkout(ambigCheckout1, ambigLegacyAsset, at), // two legacy rows share its key
      checkout(ambigB2, ambigCheckoutAsset, at), // two checkouts share the key of one legacy row...
      checkout(randomUUID(), ambigCheckoutAsset, at), // ...
      checkout(ledgerOnly, ledgerOnlyAsset, at), // ledger-only: no legacy row at all
    ]);
  }, 180_000);

  afterAll(async () => {
    migration.BATCH_SIZE = defaultBatchSize;
    await db?.raw('DELETE FROM checkouts WHERE tenant = ?', [tenant]).catch(() => undefined);
    await db?.raw('DELETE FROM asset_assignments WHERE tenant = ?', [tenant]).catch(() => undefined);
    await db?.raw('DELETE FROM assets WHERE tenant = ?', [tenant]).catch(() => undefined);
    await db?.raw('DELETE FROM contacts WHERE tenant = ?', [tenant]).catch(() => undefined);
    await db?.raw('DELETE FROM clients WHERE tenant = ?', [tenant]).catch(() => undefined);
    await db?.raw('DELETE FROM tenants WHERE tenant = ?', [tenant]).catch(() => undefined);
    await migration.up(db).catch(() => undefined);
    await db?.destroy().catch(() => undefined);
  }, 60_000);

  it('links S1 and unambiguous post-S1 rows, leaves ambiguous and ledger-only rows NULL, and is idempotent', async () => {
    await migration.up(db);
    const first = await link();
    expect(first[s1Id]).toBe(s1Id);
    expect(first[postCheckout]).toBe(postAssignment);
    expect(first[postCheckout]).not.toBe(postCheckout);
    expect(first[ambigCheckout1]).toBeNull();
    expect(first[ambigB2]).toBeNull();
    expect(first[ledgerOnly]).toBeNull();
    const ambiguousCheckoutRows = (await db('checkouts').where({ tenant, item_id: ambigCheckoutAsset }).select('legacy_assignment_id'));
    expect(ambiguousCheckoutRows.every((r: any) => r.legacy_assignment_id === null)).toBe(true);

    await migration.up(db);
    expect(await link()).toEqual(first);
  }, 120_000);

  it('produces the same links when every backfill batch holds a single row', async () => {
    const expected = await link();
    await db('checkouts').where({ tenant }).update({ legacy_assignment_id: null });
    migration.BATCH_SIZE = 1;
    try {
      await migration.up(db);
    } finally {
      migration.BATCH_SIZE = defaultBatchSize;
    }
    const batched = await link();
    expect(batched).toEqual(expected);
    expect(batched[s1Id2]).toBe(s1Id2);
    expect(batched[postCheckout2]).toBe(postAssignment2);
    expect(batched[ambigCheckout1]).toBeNull();
    expect(batched[ambigB2]).toBeNull();
  }, 120_000);

  it('enforces uniqueness of a legacy id per tenant', async () => {
    await expect(
      db('checkouts').where({ tenant, checkout_id: ledgerOnly }).update({ legacy_assignment_id: postAssignment }),
    ).rejects.toThrow(/idx_checkouts_legacy_assignment_id|unique/i);
  });
});
