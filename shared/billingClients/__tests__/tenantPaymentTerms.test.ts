import { describe, expect, it, vi } from 'vitest';

const row = vi.hoisted(() => ({ current: undefined as { default_payment_terms?: unknown } | undefined }));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (_knex: unknown, tenant: string) => ({
    table: () => ({
      first: async () => row.current,
      where: ({ payment_term_id }: { payment_term_id: string }) => ({
        first: async () => tenant === 't' ? {
          payment_term_id, name: 'À réception', kind: 'days', days: 0, is_active: false,
        } : undefined,
      }),
    }),
  }),
}));

import {
  paymentTermDisplayName,
  readTenantDefaultPaymentTerms,
  resolveTenantDefaultPaymentTerms,
} from '../tenantPaymentTerms';

const knex = {} as any;

describe('tenantPaymentTerms', () => {
  it('shows archived and built-in names and legacy text, hiding unresolved IDs', async () => {
    const id = '897f049a-0592-4c54-ab0d-f76fd4da0bbd';
    expect(await paymentTermDisplayName(knex, 't', id)).toBe('À réception');
    expect(await paymentTermDisplayName(knex, 'other', id)).toBeNull();
    expect(await paymentTermDisplayName(knex, 't', 'net_14')).toBe('Net 14');
    expect(await paymentTermDisplayName(knex, 't', '30 days')).toBe('30 days');
  });

  it('returns a recognised stored term', async () => {
    row.current = { default_payment_terms: 'net_14' };
    expect(await readTenantDefaultPaymentTerms(knex, 't')).toBe('net_14');
    expect(await resolveTenantDefaultPaymentTerms(knex, 't')).toBe('net_14');
  });

  it.each([
    ['missing row', undefined],
    ['NULL column', { default_payment_terms: null }],
    ['empty string', { default_payment_terms: '' }],
    ['unknown value', { default_payment_terms: 'net_45' }],
  ])('treats %s as unset and falls back to Net 30', async (_name, value) => {
    row.current = value as any;
    expect(await readTenantDefaultPaymentTerms(knex, 't')).toBeNull();
    expect(await resolveTenantDefaultPaymentTerms(knex, 't')).toBe('net_30');
  });
});
