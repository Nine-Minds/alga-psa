import { afterAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { recordingKnex, type CapturedKnexQuery } from '@alga-psa/db/testing';
import {
  markTaxProviderDocumentPending,
  prepareTaxProviderRefundDocument,
} from './taxProviderDocumentRepository';

// tax_provider_documents is distributed on Citus, which rejects any
// non-IMMUTABLE function in the DO UPDATE SET list of an upsert, even when the
// row is new. This runs inside the invoice save, so the save would roll back.
// Plain Postgres accepts such a statement, so the SQL itself is checked.

const NON_IMMUTABLE = /\b(now\s*\(|current_timestamp|current_date|localtimestamp|clock_timestamp|statement_timestamp|transaction_timestamp)/i;

const dbs: Knex[] = [];

afterAll(async () => {
  await Promise.all(dbs.map((db) => db.destroy()));
});

describe('marking a tax provider document pending is a valid upsert on Citus', () => {
  it('bumps updated_at with a bound timestamp, not a database function', async () => {
    const captured: CapturedKnexQuery[] = [];
    const db = recordingKnex(captured, () => ({
      rows: [{ total_amount: null, taxable_amount: null, tax_amount: null }],
      command: 'INSERT',
    }));
    dbs.push(db);

    const before = Date.now();
    await markTaxProviderDocumentPending(db, 'tenant-1', {
      invoiceId: '00000000-0000-4000-8000-000000000001',
      provider: 'avalara',
      documentCode: 'INV-1',
    });

    expect(captured).toHaveLength(1);
    const { sql, bindings } = captured[0];
    const match = /on conflict[\s\S]*?do update set([\s\S]*?)(?:\bwhere\b|\breturning\b|$)/i.exec(sql);
    expect(match, `expected an ON CONFLICT ... DO UPDATE SET upsert, got: ${sql}`).not.toBeNull();
    const setClause = match![1];

    expect(setClause).toMatch(/"updated_at"\s*=\s*\$\d+/);
    expect(setClause).not.toMatch(NON_IMMUTABLE);

    const updatedAtParam = Number(/"updated_at"\s*=\s*\$(\d+)/.exec(setClause)![1]);
    const updatedAt = bindings[updatedAtParam - 1];
    expect(updatedAt).toBeInstanceOf(Date);
    expect((updatedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('prepares a refund document with a bound updated_at timestamp, not a database function', async () => {
    const captured: CapturedKnexQuery[] = [];
    const db = recordingKnex(captured, () => ({
      rows: [{ total_amount: null, taxable_amount: null, tax_amount: null }],
      command: 'INSERT',
    }));
    dbs.push(db);

    const before = Date.now();
    await prepareTaxProviderRefundDocument(db, 'tenant-1', {
      invoiceId: '00000000-0000-4000-8000-000000000002',
      provider: 'avalara',
      documentCode: '00000000-0000-4000-8000-000000000002:refund',
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: 'ORIG-1',
    });

    expect(captured).toHaveLength(1);
    const { sql, bindings } = captured[0];
    const match = /on conflict[\s\S]*?do update set([\s\S]*?)(?:\bwhere\b|\breturning\b|$)/i.exec(sql);
    expect(match, `expected an ON CONFLICT ... DO UPDATE SET upsert, got: ${sql}`).not.toBeNull();
    const setClause = match![1];

    expect(setClause).toMatch(/"updated_at"\s*=\s*\$\d+/);
    expect(setClause).not.toMatch(NON_IMMUTABLE);

    const updatedAtParam = Number(/"updated_at"\s*=\s*\$(\d+)/.exec(setClause)![1]);
    const updatedAt = bindings[updatedAtParam - 1];
    expect(updatedAt).toBeInstanceOf(Date);
    expect((updatedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
  });
});
