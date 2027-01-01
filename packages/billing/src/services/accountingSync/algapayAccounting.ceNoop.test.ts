import { afterEach, expect, it, vi } from 'vitest';
import { filterAdjustmentEchoes, planAdjustmentSync, reconcileAdjustmentSync, prepareAdjustmentAccounting, queueAdjustmentAccounting, findAdjustmentVoidHold } from './algapayAccounting';

afterEach(() => vi.unstubAllEnvs());

it.each(['community', 'ee'])('leaves a CE build inert with EDITION=%s', async edition => {
  vi.stubEnv('EDITION', edition);
  const forbidden = () => { throw new Error('Community accounting must not read posting or database state'); };
  const trx = new Proxy(forbidden, { get: forbidden }) as unknown as Parameters<typeof queueAdjustmentAccounting>[0];
  const posting = new Proxy({}, { get: forbidden }) as Parameters<typeof queueAdjustmentAccounting>[1];
  await expect(prepareAdjustmentAccounting('tenant')).resolves.toBeUndefined();
  await expect(queueAdjustmentAccounting(trx, posting, undefined)).resolves.toEqual({ status: 'not_configured' });
  const scope = { knex: trx, tenantId: 'tenant', adapterType: 'xero', targetRealm: 'realm' };
  const changes = [{ entityType: 'Payment' as const, externalId: 'payment', deleted: false, syncToken: '1' }];
  await expect(planAdjustmentSync(scope)).resolves.toBeUndefined();
  await expect(filterAdjustmentEchoes(scope, changes)).resolves.toBe(changes);
  await expect(findAdjustmentVoidHold(scope, 'invoice')).resolves.toBeUndefined();
  const adapter = new Proxy({}, { get: forbidden }) as Parameters<typeof reconcileAdjustmentSync>[1];
  await expect(reconcileAdjustmentSync(scope, adapter)).resolves.toBeUndefined();
});
