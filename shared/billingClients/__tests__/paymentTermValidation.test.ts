import { describe, expect, it, vi } from 'vitest';
import { PAYMENT_TERMS } from '../paymentPreferences';
import { assertPaymentTermAssignment, InvalidPaymentTermError } from '../paymentTermValidation';

const id = '155d46b9-e3b7-441a-8f03-25728d5dea70';
const trx = { isTransaction: true } as any;
vi.mock('@alga-psa/db/tenantDb', () => ({
  tenantDb: (_trx: unknown, tenant: string) => ({
    table: (name: string) => ({
      where: ({ payment_term_id }: any) => ({
        forShare() {},
        first: async () => name === 'tenant_payment_terms' && tenant !== 'foreign' && payment_term_id === id
          ? { is_active: tenant === 'active' } : undefined,
      }),
    }),
  }),
}));

describe('assignment validation', () => {
  it.each([...PAYMENT_TERMS, '', null, undefined, id])('accepts %s', async value => {
    await assertPaymentTermAssignment(trx, 'active', value);
  });
  it.each(['foreign', 'archived'])('rejects new %s assignments', async tenant => {
    await expect(assertPaymentTermAssignment(trx, tenant, id)).rejects.toThrow(InvalidPaymentTermError);
  });
  it('allows only identical legacy text on the original record', async () => {
    await assertPaymentTermAssignment(trx, 'active', '30 days', '30 days');
    await expect(assertPaymentTermAssignment(trx, 'active', '30 days', '20 days')).rejects.toThrow(InvalidPaymentTermError);
    await expect(assertPaymentTermAssignment(trx, 'active', 30, 30)).rejects.toThrow(InvalidPaymentTermError);
  });
  it('only grandfathers an unchanged local archived reference', async () => {
    await assertPaymentTermAssignment(trx, 'archived', id, id);
    await expect(assertPaymentTermAssignment(trx, 'foreign', id, id)).rejects.toThrow(InvalidPaymentTermError);
  });
  it.each(['Net 20', 'net_90', 20, {}, id.replace('155d', '355d')])('rejects unknown %s', async value => {
    await expect(assertPaymentTermAssignment(trx, 'active', value)).rejects.toThrow(InvalidPaymentTermError);
  });
});
