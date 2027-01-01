import { describe, expect, it, vi } from 'vitest';
import { resolveEffectiveTaxSourceForClientInternal } from '../resolveEffectiveTaxSource';

function makeFakeKnex(options: {
  clientRow?: { tax_source_override?: string | null };
  tenantRow?: { default_tax_source?: string | null; allow_external_tax_override?: boolean };
}) {
  const queries: Array<{ table: string; criteria: unknown }> = [];
  const conn = ((table: string) => {
    let criteria: unknown = null;
    const builder: any = {
      where(c: unknown) {
        if (criteria && typeof criteria === 'object' && typeof c === 'object' && c) {
          criteria = { ...(criteria as object), ...(c as object) };
        } else {
          criteria = c;
        }
        return builder;
      },
      select() {
        return builder;
      },
      async first() {
        queries.push({ table, criteria });
        if (table === 'client_tax_settings') return options.clientRow;
        if (table === 'tenant_settings') return options.tenantRow;
        return undefined;
      },
    };
    return builder;
  }) as any;
  return { conn, queries };
}

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
  }),
}));

describe('resolveEffectiveTaxSourceForClientInternal', () => {
  it('returns internal without querying when tenant is missing', async () => {
    const { conn, queries } = makeFakeKnex({});
    await expect(resolveEffectiveTaxSourceForClientInternal(conn, null, 'client-1')).resolves.toEqual({
      taxSource: 'internal',
      isOverride: false,
    });
    expect(queries).toEqual([]);
  });

  it('prefers tenant-scoped client_tax_settings override when present', async () => {
    const { conn, queries } = makeFakeKnex({
      clientRow: { tax_source_override: 'external' },
      tenantRow: { default_tax_source: 'internal' },
    });
    await expect(resolveEffectiveTaxSourceForClientInternal(conn, 'tenant-a', 'client-1')).resolves.toEqual({
      taxSource: 'external',
      isOverride: true,
    });
    expect(queries).toEqual([
      { table: 'client_tax_settings', criteria: { tenant: 'tenant-a', client_id: 'client-1' } },
    ]);
  });

  it('falls back to tenant_settings default_tax_source and internal when unset', async () => {
    const { conn } = makeFakeKnex({
      clientRow: undefined,
      tenantRow: { default_tax_source: 'external' },
    });
    await expect(resolveEffectiveTaxSourceForClientInternal(conn, 'tenant-a', 'client-1')).resolves.toEqual({
      taxSource: 'external',
      isOverride: false,
    });

    const empty = makeFakeKnex({ clientRow: undefined, tenantRow: undefined });
    await expect(resolveEffectiveTaxSourceForClientInternal(empty.conn, 'tenant-a', 'client-1')).resolves.toEqual({
      taxSource: 'internal',
      isOverride: false,
    });
  });
});
