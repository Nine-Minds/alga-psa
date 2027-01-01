import { z } from 'zod';
import {
  assetClosedFields,
  assetColumnsOpenTo,
  resolveAssetAuthorizationRecords,
  resolveAuthorizationSubjectForUser,
  type AssetAuthUser,
} from '@alga-psa/authorization/assetReadAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { createApiRecordReads } from '@alga-psa/authorization/rest/recordReads';
import { tenantDb } from '@alga-psa/db';
import { apiRecordsContent } from '@alga-psa/shared/lib/recordsExport/apiRecords';
import {
  RecordsExportRefusedError,
  recordsExportBatches,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { selectAssetApiColumns, withAssetIdentity } from '../assetApiRows';
import { EMPTY_ASSET_EXPORT_HOLDER, loadAssetExportHolders } from '../assetExportHolders';

const values = z.array(z.string()).optional();
const paramsSchema = z.object({ asset_types: values, statuses: values, client_ids: values, fields: values });
type AssetExportParams = z.infer<typeof paramsSchema>;

/** `GET /api/v1/assets/export`: the assets the caller may read with who holds them, newest first. */
export const assetApiExport: RecordsExportDefinition = {
  source: 'api.assets',
  origin: 'api',
  resource: 'asset',
  formats: ['csv', 'json'],
  parseParams(raw) {
    const params = paramsSchema.safeParse(raw);
    if (!params.success) throw new RecordsExportRefusedError('INVALID', 'The asset filters are not valid.');
    return params.data;
  },
  fileName: () => 'assets',
  async open({ trx, tenant, user, apiKeyId, params, format }) {
    const { asset_types, statuses, client_ids, fields } = params as AssetExportParams;
    const db = tenantDb(trx, tenant);
    const requestCache = new RequestLocalAuthorizationCache();
    const { createPredicateGuard, projectApiResourceReads } = createApiRecordReads();
    const authUser = { ...user, apiKeyId: apiKeyId ?? null } as unknown as AssetAuthUser;
    const closedFields = assetClosedFields(await resolveAuthorizationSubjectForUser(trx, tenant, authUser, apiKeyId, requestCache));
    const columns = await assetColumnsOpenTo(trx, closedFields) ?? ['assets.*'];

    const matching = db.table('assets').orderBy('assets.created_at', 'desc').orderBy('assets.asset_id');
    // A filter on a field the caller may not read matches nothing. Compared as text: an id nobody has is not an error.
    const guard = await createPredicateGuard(trx, { tenant, user, apiKeyId }, 'asset');
    for (const [column, wanted] of [['asset_type', asset_types], ['status', statuses], ['client_id', client_ids]] as const) {
      if (wanted?.length) guard.filter(matching, `assets.${column}`, (query, name) => { query.whereRaw('??::text = ANY(?)', [name, wanted]); });
    }
    const ids: string[] = await matching.pluck('assets.asset_id');

    return apiRecordsContent(format, recordsExportBatches(ids, async (batch) => {
      const query = db.table('assets').whereIn('assets.asset_id', batch).orderBy('assets.created_at', 'desc').orderBy('assets.asset_id');
      const assets = await withAssetIdentity(trx, tenant, await selectAssetApiColumns(query, trx, tenant, columns), { authUser, closedFields });
      const contexts = await resolveAssetAuthorizationRecords(trx, tenant, assets as any);
      const readable: Array<Record<string, any>> = await projectApiResourceReads({
        knex: trx, tenant, user, apiKeyId, kind: 'asset', requestCache, records: assets, recordContextForRecord: (asset) => contexts.get(asset.asset_id),
      });

      // The holder columns name the same holder as the asset's own holder fields, so a row without those does not get them back.
      const holderVisible = (asset: Record<string, any>) => 'holder_kind' in asset && 'holder_id' in asset;
      const holders = await loadAssetExportHolders(trx, tenant, readable.filter(holderVisible).map((asset) => String(asset.asset_id)));
      const rows = readable.map((asset): Record<string, any> => (
        holderVisible(asset) ? { ...asset, ...(holders.get(String(asset.asset_id)) ?? EMPTY_ASSET_EXPORT_HOLDER) } : asset));
      return fields?.length ? rows.map((row) => Object.fromEntries(fields.filter((key) => key in row).map((key) => [key, row[key]]))) : rows;
    }), {
      envelope: { head: '{"success":true,"data":[', tail: `],"meta":${JSON.stringify({ timestamp: new Date().toISOString(), version: '1.0.0' })}}` },
    });
  },
};
