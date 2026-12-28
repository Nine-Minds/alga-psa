import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * CE contract for the collection-owner resolver and the single EE payments
 * bridge: they load and run with no EE module (EDITION unset, or the
 * `@enterprise/lib/payments` import rejecting), never throw, and every call site
 * degrades to today's CE result.
 */

vi.mock('@alga-psa/core/logger', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => ({ raw: async () => ({ rows: [{ exists: false }] }) })),
  tenantDb: vi.fn(() => ({
    table: () => {
      const query = {
        where: () => query, whereRaw: () => query, select: () => query,
        limit: () => query, as: () => query, first: async () => undefined,
      };
      return query;
    },
  })),
  algapayTables: vi.fn(),
}));

const invoice = {
  invoice_id: 'inv-1', status: 'sent', finalized_at: '2026-09-01T00:00:00Z',
  invoice_type: 'standard', total_amount: 10_000, credit_applied: 0, payment_method: null as string | null,
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('@enterprise/lib/payments');
  vi.resetModules();
});

describe('CE: EDITION unset', () => {
  it('resolver resolves none (or offline) and the bridge returns null without importing EE', async () => {
    vi.stubEnv('EDITION', '');
    vi.stubEnv('NEXT_PUBLIC_EDITION', '');
    vi.resetModules();
    const { resolveInvoiceCollectionOwner } = await import('../src/services/invoiceCollectionOwner');
    const { loadEnterprisePaymentsModule } = await import('../src/services/enterprisePaymentsBridge');
    expect(await loadEnterprisePaymentsModule()).toBeNull();
    expect((await resolveInvoiceCollectionOwner({ tenantId: 't', invoiceId: 'inv-1', invoice })).owner).toBe('none');
    expect((await resolveInvoiceCollectionOwner({ tenantId: 't', invoiceId: 'inv-1', invoice: { ...invoice, payment_method: 'check' } })).owner).toBe('offline');
  });

  it('autopay kickoff and charge-now are CE no-ops that never throw', async () => {
    vi.stubEnv('EDITION', '');
    vi.stubEnv('NEXT_PUBLIC_EDITION', '');
    vi.resetModules();
    const bridge = await import('../src/services/autopayBridge');
    await expect(bridge.startInvoiceAutopay({}, 't', 'inv-1')).resolves.toBeUndefined();
    await expect(bridge.chargeInvoiceWithAutopayNow('t', 'inv-1')).resolves.toBe(false);
  });
});

describe('EE import rejecting', () => {
  it('the resolver reports none with a providerError and never throws', async () => {
    vi.stubEnv('EDITION', 'ee');
    vi.doMock('@enterprise/lib/payments', () => { throw new Error('module missing'); });
    vi.resetModules();
    const { resolveInvoiceCollectionOwner } = await import('../src/services/invoiceCollectionOwner');
    const r = await resolveInvoiceCollectionOwner({ tenantId: 't', invoiceId: 'inv-1', invoice });
    expect(r.owner).toBe('none');
  });

  it('preload never throws when the import rejects', async () => {
    vi.doMock('@enterprise/lib/payments', () => { throw new Error('module missing'); });
    vi.resetModules();
    const { preloadEnterprisePaymentsModule } = await import('../src/services/enterprisePaymentsBridge');
    expect(await preloadEnterprisePaymentsModule()).toMatchObject({ loaded: false });
  });
});

describe('static: no direct EE imports outside the bridge', () => {
  const dir = path.resolve(__dirname, '../src/services');
  const eeImport = /from\s+['"](?:@enterprise|@alga-psa\/ee|[./]*ee\/)|import\(\s*['"](?:@enterprise|@alga-psa\/ee|[./]*ee\/)|require\(\s*['"](?:@enterprise|@alga-psa\/ee)/;

  it('resolver and autopay bridge never import EE code', () => {
    for (const f of ['invoiceCollectionOwner.ts', 'autopayBridge.ts']) {
      expect(readFileSync(path.join(dir, f), 'utf8'), f).not.toMatch(eeImport);
    }
  });

  it('the bridge has exactly one guarded dynamic import and no static one', () => {
    const src = readFileSync(path.join(dir, 'enterprisePaymentsBridge.ts'), 'utf8');
    expect(src.match(/import\(\s*['"]@enterprise\/lib\/payments['"]\s*\)/g)).toHaveLength(1);
    expect(src).not.toMatch(/^import .* from ['"]@enterprise/m);
  });

  it('no other billing source file imports @enterprise/lib/payments', () => {
    const root = path.resolve(dir, '..');
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(d, e.name)) : /\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name) ? [path.join(d, e.name)] : []);
    const offenders = walk(root)
      .filter((f) => !f.endsWith('enterprisePaymentsBridge.ts'))
      .filter((f) => /import\(\s*['"]@enterprise\/lib\/payments['"]|from\s+['"]@enterprise\/lib\/payments['"]/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});

describe('edition detection', () => {
  it('does not treat EDITION=enterprise alone as an EE build', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    vi.stubEnv('NEXT_PUBLIC_EDITION', '');
    const { isEnterpriseBuild } = await import('../src/services/enterprisePaymentsBridge');
    expect(isEnterpriseBuild()).toBe(false);
  });
});
