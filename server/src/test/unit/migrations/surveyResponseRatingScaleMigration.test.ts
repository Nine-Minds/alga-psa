/**
 * survey_responses.rating_scale backfill.
 *
 * The analytics SQL evaluates the negative rule per row, so every response
 * needs the scale it was actually answered on. Two things have to hold: the
 * column can never be null where that SQL reads it, and the backfill must be
 * one statement per (tenant, template) with literal values — a column
 * reference in SET, or a statement per response, is what Citus refuses or
 * cannot afford.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const migration = require(path.resolve(
  __dirname,
  '../../../../migrations/20261204120100_add_survey_response_rating_scale.cjs',
));

type Statement = { table: string; where: Record<string, unknown>; values: Record<string, unknown> };

function stubKnex(templates: Array<{ tenant: string; template_id: string; rating_scale: unknown }>) {
  const raw: string[] = [];
  const updates: Statement[] = [];
  const reads: string[] = [];

  const knex: any = (table: string) => {
    const builder: any = {
      _where: {} as Record<string, unknown>,
      select: (..._columns: string[]) => {
        reads.push(table);
        return Promise.resolve(templates);
      },
      where(criteria: Record<string, unknown>) {
        builder._where = criteria;
        return builder;
      },
      update(values: Record<string, unknown>) {
        updates.push({ table, where: builder._where, values });
        return Promise.resolve(1);
      },
    };
    return builder;
  };
  knex.schema = { hasColumn: async () => false };
  knex.raw = async (sql: string) => {
    raw.push(sql);
  };

  return { knex, raw, updates, reads };
}

describe('survey response rating_scale migration', () => {
  it('adds the column with a default and NOT NULL, so the analytics SQL never reads a null', async () => {
    const { knex, raw } = stubKnex([]);
    await migration.up(knex);
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatch(/ALTER TABLE survey_responses ADD COLUMN rating_scale INTEGER NOT NULL DEFAULT 5/);
  });

  it('backfills one statement per (tenant, template), never one per response', async () => {
    const templates = [
      { tenant: 'tenant-a', template_id: 'template-1', rating_scale: 10 },
      { tenant: 'tenant-a', template_id: 'template-2', rating_scale: 3 },
      { tenant: 'tenant-a', template_id: 'template-3', rating_scale: 5 },
      { tenant: 'tenant-b', template_id: 'template-4', rating_scale: '10' },
    ];
    const { knex, updates, reads } = stubKnex(templates);
    await migration.up(knex);

    expect(reads).toEqual(['survey_templates']);
    // Only the templates that are not already on the column default.
    expect(updates).toEqual([
      { table: 'survey_responses', where: { tenant: 'tenant-a', template_id: 'template-1' }, values: { rating_scale: 10 } },
      { table: 'survey_responses', where: { tenant: 'tenant-a', template_id: 'template-2' }, values: { rating_scale: 3 } },
      { table: 'survey_responses', where: { tenant: 'tenant-b', template_id: 'template-4' }, values: { rating_scale: 10 } },
    ]);
  });

  it('writes literal values and always scopes by tenant', async () => {
    const { knex, updates } = stubKnex([
      { tenant: 'tenant-a', template_id: 'template-1', rating_scale: 10 },
      { tenant: 'tenant-b', template_id: 'template-2', rating_scale: null },
    ]);
    await migration.up(knex);

    for (const update of updates) {
      expect(typeof update.values.rating_scale, JSON.stringify(update)).toBe('number');
      expect(Object.keys(update.where).sort()).toEqual(['template_id', 'tenant']);
    }
    // A template with no usable scale falls through to the column default.
    expect(updates.map((update) => update.where.tenant)).toEqual(['tenant-a']);
  });

  it('skips the column when it already exists', async () => {
    const { knex, raw } = stubKnex([]);
    knex.schema.hasColumn = async () => true;
    await migration.up(knex);
    expect(raw).toEqual([]);
  });
});
