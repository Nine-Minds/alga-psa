/**
 * Knex-level get/set for the Phase 3 sync settings blocks (EE-only).
 *
 * `settings.contact_sync` and `settings.kb_sync` live in the existing
 * hudu_integrations.settings jsonb — no new column, no migration. Writes go
 * through mergeHuduSettings so sibling keys (companies_cache,
 * asset_layout_type_map, autoSync, last_sync) are never clobbered.
 *
 * The jsonb contracts themselves are pure and live in `./contactFieldMap` /
 * `./kbSyncConfig` (client-safe); they are re-exported here so server importers
 * keep a single import surface.
 */

import type { Knex } from 'knex';
import { getHuduIntegration, mergeHuduSettings } from './huduIntegrationRepository';
import {
  HUDU_CONTACT_SYNC_KEY,
  normalizeHuduContactSync,
  parseHuduContactSync,
  type HuduContactSyncSettings,
} from './contactFieldMap';
import {
  HUDU_KB_SYNC_KEY,
  normalizeHuduKbSync,
  parseHuduKbSync,
  type HuduKbSyncSettings,
} from './kbSyncConfig';

export * from './contactFieldMap';
export * from './kbSyncConfig';

export async function getHuduContactSyncSettings(
  knex: Knex,
  tenant: string
): Promise<HuduContactSyncSettings> {
  const row = await getHuduIntegration(knex, tenant);
  return parseHuduContactSync(row?.settings);
}

export async function setHuduContactSyncSettings(
  knex: Knex,
  tenant: string,
  input: unknown
): Promise<HuduContactSyncSettings> {
  const normalized = normalizeHuduContactSync(input);
  await mergeHuduSettings(knex, tenant, { [HUDU_CONTACT_SYNC_KEY]: normalized });
  return normalized;
}

export async function getHuduKbSyncSettings(knex: Knex, tenant: string): Promise<HuduKbSyncSettings> {
  const row = await getHuduIntegration(knex, tenant);
  return parseHuduKbSync(row?.settings);
}

export async function setHuduKbSyncSettings(
  knex: Knex,
  tenant: string,
  input: unknown
): Promise<HuduKbSyncSettings> {
  const normalized = normalizeHuduKbSync(input);
  await mergeHuduSettings(knex, tenant, { [HUDU_KB_SYNC_KEY]: normalized });
  return normalized;
}
