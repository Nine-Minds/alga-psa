import type { Knex } from 'knex';
import type { AssetQueryParams } from '@alga-psa/types';

// Only these expressions can enter SQL. The same values drive filtering and ordering.
const textColumns = {
  name: 'assets.name', asset_tag: 'assets.asset_tag', asset_type: 'assets.asset_type',
  serial_number: 'assets.serial_number', manufacturer: 'assets.manufacturer', model: 'assets.model',
  status: 'assets.status', location: 'assets.location', client_name: 'clients.client_name',
  contact_name: 'contacts.full_name', held_by: 'holder.value', group: 'ag.name',
  agent: "case when assets.rmm_provider is null or assets.rmm_device_id is null then 'unmanaged' else coalesce(assets.agent_status, 'unknown') end",
  os: "nullif(concat_ws(' ', coalesce(ws.os_type, sv.os_type, mob.os_type), coalesce(ws.os_version, sv.os_version, mob.os_version)), '')",
  details: `case
    when ws.asset_id is not null then concat_ws(' - ', ws.os_type, ws.cpu_model, ws.ram_gb || 'GB RAM')
    when sv.asset_id is not null then concat_ws(' - ', sv.os_type, sv.cpu_model, sv.ram_gb || 'GB RAM')
    when net.asset_id is not null then concat_ws(' - ', net.device_type, net.management_ip)
    when mob.asset_id is not null then concat_ws(' - ', mob.os_type, mob.model)
    when pr.asset_id is not null then concat_ws(' - ', pr.model, case when pr.is_network_printer then 'Network' else 'Local' end)
  end`,
};

// Mirror patchSummary's precedence, including older agents with only a combined pending count.
const patchState = `case
  when assets.rmm_provider is null or (ws.asset_id is null and sv.asset_id is null) then 'missing'
  when coalesce(ws.failed_patches, sv.failed_patches, 0) > 0 then 'failed'
  when coalesce(ws.pending_os_patches, sv.pending_os_patches, 0) + coalesce(ws.pending_software_patches, sv.pending_software_patches, 0) > 0
    or coalesce(ws.pending_patches, sv.pending_patches, 0) > 0 then 'pending'
  else 'current' end`;

const specialSorts = {
  coverage: 'assets.warranty_end_date',
  due: 'co.expected_checkin_at',
  agent_status: textColumns.agent,
  patching: `case (${patchState}) when 'current' then 1 when 'pending' then 2 when 'failed' then 3 end`,
  import_source: `(select m.source_record_id from migration_identity_mappings m
    where m.tenant = assets.tenant and m.target_entity_id = assets.asset_id and m.target_entity_type = 'asset'
    order by m.created_at desc, m.migration_identity_mapping_id asc limit 1)`,
};

type Columns = NonNullable<AssetQueryParams['column_filters']>;

/** Join only the relations needed by a derived column. Every join is at most one row per asset. */
export function applyAssetTableColumns(
  query: Knex.QueryBuilder, filters: Columns = {}, sort?: string, readableGroups: string[] = [],
  holderNames: Record<string, string | null> = {},
) {
  const details = filters.details || sort === 'details';
  const os = filters.os || sort === 'os';
  const extension = (type: string, alias: string) => {
    query.leftJoin(`${type}_assets as ${alias}`, function () {
      this.on(`${alias}.tenant`, 'assets.tenant').andOn(`${alias}.asset_id`, 'assets.asset_id').andOnVal('assets.asset_type', type);
    });
  };
  if (details || os || filters.patching || sort === 'patching') {
    extension('workstation', 'ws');
    extension('server', 'sv');
  }
  if (details || os) extension('mobile_device', 'mob');
  if (details) {
    extension('network_device', 'net');
    extension('printer', 'pr');
  }
  if (filters.held_by || sort === 'held_by') {
    query.joinRaw(
      "left join jsonb_each_text(?::jsonb) as holder on holder.key = assets.holder_kind || ':' || assets.holder_id::text",
      [JSON.stringify(holderNames)],
    );
  }
  if (sort === 'due') {
    query.leftJoin('checkouts as co', function () {
      this.on('co.tenant', 'assets.tenant').andOn('co.item_id', 'assets.asset_id')
        .andOnVal('co.item_kind', 'asset').andOnVal('co.state', 'open').onNull('co.checked_in_at');
    });
  }
  if (filters.group || sort === 'group') {
    query.leftJoin('asset_group_members as gm', function () {
      this.on('gm.tenant', 'assets.tenant').andOn('gm.asset_id', 'assets.asset_id');
    }).leftJoin('asset_groups as ag', function () {
      this.on('ag.tenant', 'assets.tenant').andOn('ag.group_id', 'gm.group_id').onIn('ag.group_id', readableGroups);
    });
  }
  for (const [key, value] of Object.entries(filters)) {
    if (!value || !Object.hasOwn(textColumns, key)) continue;
    const expression = textColumns[key as keyof typeof textColumns];
    query.whereRaw(`(${expression}) ilike ?`, ['%' + value.replace(/[\\%_]/g, '\\$&') + '%']);
  }
  if (filters.patching) query.whereRaw(`(${patchState}) = ?`, [filters.patching]);
  if (filters.coverage === 'missing') query.whereNull('assets.warranty_end_date');
  else if (filters.coverage) {
    // warrantyDaysRemaining rounds to the nearest day.
    query.whereRaw(`assets.warranty_end_date ${filters.coverage === 'expired' ? '<' : '>='} now() - interval '12 hours'`);
  }
}

export function sortAssetTable(query: Knex.QueryBuilder, by?: string, direction: 'asc' | 'desc' = 'desc') {
  if (by && Object.hasOwn(textColumns, by)) {
    query.orderByRaw(`lower(${textColumns[by as keyof typeof textColumns]}) ${direction} nulls last`);
  } else if (by && Object.hasOwn(specialSorts, by)) {
    query.orderByRaw(`${specialSorts[by as keyof typeof specialSorts]} ${direction} nulls last`);
  }
  query.orderBy('assets.created_at', by === 'created_at' ? direction : 'desc').orderBy('assets.asset_id', 'asc');
}
