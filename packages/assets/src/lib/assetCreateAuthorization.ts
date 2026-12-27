import type { Knex } from 'knex';
import { RecordCreateDeniedError } from '@alga-psa/authorization/recordCreateAuthorization';
import { authorizeAssetCreate, createAssetReadContext, type AssetAuthUser } from './assetReadAuthorization';

export async function assertAssetCreateAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  clientId: string | null | undefined,
): Promise<void> {
  const context = await createAssetReadContext(trx, tenant, user);
  if (!await authorizeAssetCreate(trx, context, { clientId: clientId ?? null })) {
    throw new RecordCreateDeniedError('asset', 'assets');
  }
}
