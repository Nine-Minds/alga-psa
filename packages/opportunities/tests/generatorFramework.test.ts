import knex, { type Knex } from 'knex';
import { describe, expect, it, vi } from 'vitest';
import { classifyExistingSuggestion, persistGeneratedSuggestions } from '../src/lib/generators/runGenerators';

vi.mock('../src/lib/opportunityEvents', () => ({
  publishOpportunityEventAfterCommit: vi.fn(),
}));

describe('opportunity suggestion dedupe decisions', () => {
  const now = new Date('2026-07-12T12:00:00.000Z');

  it('refreshes pending facts and reopens only expired snoozes', () => {
    expect(classifyExistingSuggestion({ status: 'pending', snoozed_until: null }, now))
      .toBe('refresh');
    expect(classifyExistingSuggestion({
      status: 'snoozed',
      snoozed_until: '2026-07-12T11:59:59.000Z',
    }, now)).toBe('reopen');
    expect(classifyExistingSuggestion({
      status: 'snoozed',
      snoozed_until: '2026-07-13T00:00:00.000Z',
    }, now)).toBe('dedupe');
  });

  it('keeps accepted and dismissed dedupe keys terminal', () => {
    expect(classifyExistingSuggestion({ status: 'accepted', snoozed_until: null }, now))
      .toBe('dedupe');
    expect(classifyExistingSuggestion({ status: 'dismissed', snoozed_until: null }, now))
      .toBe('dedupe');
  });
});

describe('opportunity suggestion persistence', () => {
  const tenant = 'tenant-1';
  const suggestionId = 'suggestion-1';
  const now = new Date('2026-07-12T12:00:00.000Z');
  const generated = {
    client_id: 'client-1',
    title: 'Managed Services renewal',
    evidence: { contract_name: 'Managed Services' },
    mrr_cents: 245000,
    nrr_cents: 0,
    currency_code: 'USD',
    dedupe_key: 'renewal:assignment-1:fixed-term:2026-09-10',
  };

  function database(...results: unknown[]) {
    const compiler = knex({ client: 'pg' });
    const queries: Knex.QueryBuilder[] = [];
    const trx = Object.assign((table: string) => {
      const builder = compiler(table);
      const result = Promise.resolve(results[queries.length]);
      queries.push(builder);
      vi.spyOn(builder, 'insert');
      vi.spyOn(builder, 'update');
      // Keep real Knex builders and tenant scoping, but supply the database results.
      return Object.assign(builder, { then: result.then.bind(result) });
    }, { raw: vi.fn().mockResolvedValue(undefined) });
    const connection = { transaction: (run: (transaction: typeof trx) => unknown) => run(trx) };
    return { connection: connection as unknown as Knex, queries };
  }

  it('inserts with the tenant and a tenant-scoped conflict key', async () => {
    const { connection, queries } = database([
      { suggestion_id: suggestionId, client_id: generated.client_id },
    ]);

    await expect(persistGeneratedSuggestions(connection, tenant, 'renewal', [generated], now))
      .resolves.toEqual({ key: 'renewal', generated: 1, fired: 1, created: 1, reopened: 0, deduped: 0 });

    expect(queries[0].insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      tenant,
      status: 'pending',
      created_at: now.toISOString(),
    }));
    expect(queries[0].toSQL().sql).toContain('on conflict ("tenant", "generator_key", "dedupe_key") do nothing');
    expect(queries).toHaveLength(1);
  });

  it.each([
    { status: 'pending', snoozedUntil: null, fired: 0, reopened: 0, deduped: 1 },
    { status: 'snoozed', snoozedUntil: '2026-07-12T11:59:59.000Z', fired: 1, reopened: 1, deduped: 0 },
  ])('updates a $status suggestion without writing the tenant', async ({
    status, snoozedUntil, fired, reopened, deduped,
  }) => {
    const { connection, queries } = database(
      [],
      { suggestion_id: suggestionId, status, snoozed_until: snoozedUntil },
      1,
    );

    await expect(persistGeneratedSuggestions(connection, tenant, 'renewal', [generated], now))
      .resolves.toEqual({ key: 'renewal', generated: 1, fired, created: 0, reopened, deduped });

    const update = vi.mocked(queries[2].update);
    expect(update).toHaveBeenCalledTimes(1);
    const [payload] = update.mock.calls[0];
    expect(Object.prototype.hasOwnProperty.call(payload, 'tenant')).toBe(false);
    expect(payload).toMatchObject({ title: generated.title, updated_at: now.toISOString() });
    if (reopened) {
      expect(payload).toMatchObject({ status: 'pending', snoozed_until: null });
    } else {
      expect(payload).not.toHaveProperty('status');
      expect(payload).not.toHaveProperty('snoozed_until');
    }

    const lookup = queries[1].toSQL();
    expect(lookup.sql).toContain('where "opportunity_suggestions"."tenant" = ? and "generator_key" = ? and "dedupe_key" = ?');
    expect(lookup.bindings.slice(0, 3)).toEqual([tenant, 'renewal', generated.dedupe_key]);
    const write = queries[2].toSQL();
    expect(write.sql).toContain('where "opportunity_suggestions"."tenant" = ? and "suggestion_id" = ?');
    expect(write.bindings.slice(-2)).toEqual([tenant, suggestionId]);
  });
});
