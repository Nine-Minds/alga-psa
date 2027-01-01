import type { AdjustmentAccountingProvider } from '@alga-psa/types';

/** Community Edition has no AlgaPay adjustment accounting. */
export async function createXeroAdjustmentProvider(
  _tenantId: string, _targetRealm: string,
): Promise<AdjustmentAccountingProvider | undefined> {
  return undefined;
}
