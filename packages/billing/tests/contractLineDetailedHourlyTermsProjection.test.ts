/**
 * The detailed contract-line read must carry the LINE's own hourly terms.
 *
 * `fetchDetailedContractLines` feeds the draft-resume read
 * (getDraftContractForResume) and the template detail page, both of which
 * resolve "line value first, per-service copy second" exactly as
 * computeTimeBasedCharges does. A projection that omits
 * minimum_billable_time / round_up_to_nearest makes those reads inert: they
 * silently fall back to the per-service copy, and resume then writes that
 * stale number back over the line.
 *
 * The query double below honours the `.select()` projection (same approach as
 * contractLineMappingDetailedProjection.test.ts), so an omitted column is
 * observable here instead of being hidden by a double that returns whole rows.
 */
import { describe, expect, it } from 'vitest';

import { fetchDetailedContractLines } from '../src/repositories/contractLineRepository';
import { resolveHourlyMinutes } from '../src/lib/billing/compute/hourlyTerms';

type Row = Record<string, any>;

class FakeQuery {
  private requested: string[] | null = null;

  constructor(private readonly rows: Row[]) {}

  where() {
    return this;
  }

  andWhere() {
    return this;
  }

  leftJoin() {
    return this;
  }

  join() {
    return this;
  }

  orderBy() {
    return this;
  }

  select(columns: unknown, ...rest: unknown[]) {
    const list = Array.isArray(columns) ? columns : [columns, ...rest];
    this.requested = list.filter((column): column is string => typeof column === 'string');
    return this;
  }

  first(columns?: string | string[]) {
    if (columns) this.select(columns as any);
    const [row] = this.rows;
    return Promise.resolve(row ? this.project(row) : undefined);
  }

  then(resolve: (value: Row[]) => unknown, reject?: (error: unknown) => unknown) {
    return Promise.resolve(this.rows.map((row) => this.project(row))).then(resolve, reject);
  }

  private project(row: Row): Row {
    if (!this.requested) return { ...row };
    const projected: Row = {};
    for (const column of this.requested) {
      const match = column.match(/^\s*([A-Za-z_][\w.]*)\.([A-Za-z_][\w]*)(?:\s+as\s+([A-Za-z_][\w]*))?\s*$/i);
      const source = match ? match[2] : column;
      const key = match?.[3] ?? source;
      projected[key] = row[key] ?? row[source] ?? null;
    }
    return projected;
  }
}

function fakeKnex(fixtures: Record<string, Row[]>) {
  const knex = ((table: string) => new FakeQuery(fixtures[table] ?? [])) as any;
  knex.fn = { now: () => 'now()' };
  return knex;
}

const LIVE_HOURLY_ROW: Row = {
  tenant: 'tenant-1',
  contract_id: 'contract-1',
  contract_line_id: 'line-1',
  display_order: 0,
  custom_rate: null,
  rate_provenance: null,
  billing_timing: 'arrears',
  cadence_owner: 'client',
  location_id: null,
  billing_profile_id: null,
  invoice_line_description: null,
  invoice_line_subtitle: null,
  description: null,
  start_date: null,
  end_date: null,
  created_at: '2026-11-01T00:00:00.000Z',
  contract_line_name: 'Remote support',
  contract_line_type: 'Hourly',
  billing_frequency: 'monthly',
  enable_proration: false,
  billing_cycle_alignment: null,
  minimum_billable_time: 30,
  round_up_to_nearest: 10,
};

const TEMPLATE_HOURLY_ROW: Row = {
  tenant: 'tenant-1',
  contract_id: 'template-1',
  contract_line_id: 'template-line-1',
  display_order: 0,
  custom_rate: null,
  billing_timing: 'arrears',
  cadence_owner: 'client',
  invoice_line_description: null,
  invoice_line_subtitle: null,
  created_at: '2026-11-01T00:00:00.000Z',
  contract_line_name: 'Template remote support',
  contract_line_type: 'Hourly',
  billing_frequency: 'monthly',
  default_rate: null,
  template_enable_proration: false,
  template_billing_cycle_alignment: null,
  minimum_billable_time: 45,
  round_up_to_nearest: 5,
};

describe('fetchDetailedContractLines projects the line-level hourly terms', () => {
  it('returns the stored line minimum and rounding on a live contract line', async () => {
    const knex = fakeKnex({
      contract_templates: [],
      'contract_lines as cl': [LIVE_HOURLY_ROW],
    });

    const [line] = await fetchDetailedContractLines(knex, 'tenant-1', 'contract-1');

    expect(line.minimum_billable_time).toBe(30);
    expect(line.round_up_to_nearest).toBe(10);
    // The engine's rule over the same pair: the line wins over the per-service
    // copy, so a reader resolving line-first now agrees with what bills.
    expect(resolveHourlyMinutes(line.minimum_billable_time, 15)).toBe(30);
    expect(resolveHourlyMinutes(line.round_up_to_nearest, 15)).toBe(10);
  });

  it('keeps an explicit 0 on a live line instead of reading it as unset', async () => {
    const knex = fakeKnex({
      contract_templates: [],
      'contract_lines as cl': [{ ...LIVE_HOURLY_ROW, minimum_billable_time: 0, round_up_to_nearest: 0 }],
    });

    const [line] = await fetchDetailedContractLines(knex, 'tenant-1', 'contract-1');

    expect(line.minimum_billable_time).toBe(0);
    expect(line.round_up_to_nearest).toBe(0);
    // 0 is "none", and it beats a per-service 15 exactly as the engine does.
    expect(resolveHourlyMinutes(line.minimum_billable_time, 15)).toBe(0);
  });

  it('reports a line with no terms of its own as null so the per-service copy applies', async () => {
    const knex = fakeKnex({
      contract_templates: [],
      'contract_lines as cl': [{ ...LIVE_HOURLY_ROW, minimum_billable_time: null, round_up_to_nearest: null }],
    });

    const [line] = await fetchDetailedContractLines(knex, 'tenant-1', 'contract-1');

    expect(line.minimum_billable_time).toBeNull();
    expect(line.round_up_to_nearest).toBeNull();
    expect(resolveHourlyMinutes(line.minimum_billable_time, 15)).toBe(15);
  });

  it('returns the stored line terms on a template line', async () => {
    const knex = fakeKnex({
      contract_templates: [{ template_id: 'template-1' }],
      'contract_template_lines as lines': [TEMPLATE_HOURLY_ROW],
    });

    const [line] = await fetchDetailedContractLines(knex, 'tenant-1', 'template-1');

    expect(line.minimum_billable_time).toBe(45);
    expect(line.round_up_to_nearest).toBe(5);
    expect(resolveHourlyMinutes(line.minimum_billable_time, 15)).toBe(45);
  });
});
