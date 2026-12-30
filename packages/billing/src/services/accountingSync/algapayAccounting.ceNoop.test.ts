import { afterEach, expect, it, vi } from 'vitest';
import { queueAdjustmentAccounting } from './algapayAccounting';

afterEach(() => vi.unstubAllEnvs());

it.each(['community', 'ee'])('leaves a CE build inert with EDITION=%s', async edition => {
  vi.stubEnv('EDITION', edition);
  const forbidden = () => { throw new Error('Community accounting must not read posting or database state'); };
  const trx = new Proxy(forbidden, { get: forbidden }) as unknown as Parameters<typeof queueAdjustmentAccounting>[0];
  const posting = new Proxy({}, { get: forbidden }) as Parameters<typeof queueAdjustmentAccounting>[1];
  await expect(queueAdjustmentAccounting(trx, posting)).resolves.toEqual({ status: 'not_configured' });
});
