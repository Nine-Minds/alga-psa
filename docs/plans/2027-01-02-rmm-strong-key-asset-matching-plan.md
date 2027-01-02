# RMM Sync: Strong-Key Auto-Matching for Unmapped Manual Assets

Ticket: `alga-2027-0003994` (`402b8672-b46e-422a-b8b4-1444ddfeb311`).
Card: `d55e080e-d84e-4fcd-ad88-0c42be73348f`.
Baseline commit inspected: `3465a9204e` (`codex/seattle-d55e080e-d84e-4fcd-ad88-0c42be73348f`).
Status: Plan only — no product code or migrations have been changed.

---

## Problem & Confirmed Gaps

When MSP staff create assets manually (for example, inventory staging or receiving equipment into custody via `packages/assets/src/lib/custody/receiveEquipment.ts`) before RMM fleet sync runs, all three RMM asset ingestion paths only check provider/external-device mappings and create duplicate asset records even when serial numbers or asset tags match:

1. **`shared/rmm/sharedAssetIngestionService.ts`** (`ingestNormalizedRmmDeviceSnapshot`, lines 449–731): looks up `tenant_external_entity_mappings` (`exactAssetMapping` at lines 478–481, `anyRealmMapping` at lines 484–492) and `assets` by `{ rmm_provider, rmm_device_id }` (lines 526–534). When neither resolves, it unconditionally calls `prepareAssetIdentity` and inserts a new asset (lines 669–691). Used by Datto, Tanium, UniFi, Level.io, Action1, Xcitium, and RMM-shaped inbound webhooks (`packages/assets/src/actions/inboundActions.ts:93`).
2. **NinjaOne sync** (`ee/server/src/lib/integrations/ninjaone/sync/syncEngine.ts`): `processBatch` (lines 674–725) and `syncDevice` (lines 622–628) call `findAssetByDeviceId(deviceId)` (lines 1099–1124), and when `null` is returned they call `createNewAsset` (lines 743–852) without checking serial number or asset tag.
3. **TacticalRMM sync** (`packages/integrations/src/lib/rmm/tacticalrmm/deviceSync.ts`): `runTacticalRmmDeviceSync` (lines 726–811) queries `tenant_external_entity_mappings` for `{ integration_type: 'tacticalrmm', alga_entity_type: 'asset', external_entity_id: agentId, external_realm_id: externalOrgId }` and on miss unconditionally calls `createTacticalAssetRecord` (lines 748–760).

Because `asset_custody_events` is an append-only chain-of-custody log (`server/migrations/20261024100000_create_asset_custody.cjs:10-12`), assets with custody history cannot be deleted, forcing manual retirement and splitting history across duplicate records.

---

## 1. Shared Helper Placement, Exports, Signature & Normalization Rules

### Package boundary & placement

- `packages/assets/package.json` depends on `@alga-psa/shared` (`"@alga-psa/shared": "*"`), while `shared/package.json` has no dependency on `@alga-psa/assets`.
- Place the new strong-key matcher in **`shared/rmm/strongKeyAssetMatcher.ts`** (inside `@alga-psa/shared`).
- Leave `packages/assets/src/lib/assetMatchResolver.ts` intact for interactive/migration callers; unattended RMM sync must **never** import `@alga-psa/assets` or invoke `resolveAssetMatch` / `matchAssetFromIndex` (which include MAC and `hostname_or_name` fallbacks).
- Optionally align `packages/assets/src/lib/assetMatchResolver.ts#normalizeAssetSerial` (lines 113–117) to re-export or call `normalizeAssetSerial` from `@alga-psa/shared/rmm/strongKeyAssetMatcher` without adding placeholder filtering to `assetMatchResolver.ts` (so existing `receiveEquipment.ts` and migration reconciliation behavior stays unchanged).

### Build & export wiring (`shared/`)

1. **`shared/tsup.config.ts`** (around lines 120–125, alongside `rmm/autoAssignFromSignedInUser` and `rmm/moveRmmOrganizationAssets`):
   - Add `'rmm/strongKeyAssetMatcher': 'rmm/strongKeyAssetMatcher.ts'`.
   - Note: `packages/integrations/vitest.config.ts`, `packages/jobs`, and compiled workers resolve `@alga-psa/shared/*` via `shared/package.json` `exports` -> `dist/*` unless aliased in Vitest; `npm run build` in `shared/` must emit `shared/dist/rmm/strongKeyAssetMatcher.js`.
2. **`shared/package.json`** `exports`:
   - Already exposes `"./*": "./dist/*"`. Add explicit entries for consistency with sibling `rmm/*` and `lib/*` entries:
     - `"./rmm/strongKeyAssetMatcher": "./dist/rmm/strongKeyAssetMatcher.js"`
     - `"./rmm/strongKeyAssetMatcher.js": "./dist/rmm/strongKeyAssetMatcher.js"`

### Public API & types in `shared/rmm/strongKeyAssetMatcher.ts`

```ts
export type StrongAssetMatchKey = 'serial' | 'asset_tag';

export interface FindStrongKeyAssetMatchInput {
  tenant: string;
  clientId: string | null | undefined;
  /** Mapping namespace stored in tenant_external_entity_mappings.integration_type (e.g. 'ninjaone', 'tacticalrmm', provider, or inboundAssetMappingNamespace(slug)). */
  integrationType: string;
  serialNumber?: string | null;
  assetTag?: string | null;
  /** Lock matched candidate row(s) FOR UPDATE when running inside an active Knex transaction. */
  forUpdate?: boolean;
}

export type StrongKeyAssetMatchResult =
  | {
      outcome: 'matched';
      matchKey: StrongAssetMatchKey;
      assetId: string;
      normalizedKey: string;
    }
  | {
      outcome: 'ambiguous';
      matchKey: StrongAssetMatchKey;
      normalizedKey: string;
      candidateAssetIds: string[];
    }
  | {
      outcome: 'none';
    };

export function normalizeAssetSerial(value: unknown): string | null;
export function isPlaceholderAssetSerial(value: unknown): boolean;
export function normalizeStrongAssetSerial(value: unknown): string | null;
export function normalizeStrongAssetTag(value: unknown): string | null;
export function strongAssetTagFromSnapshot(args: { provider: string; assetTag?: string | null }): string | null;

export async function findStrongKeyAssetMatch(
  conn: Knex | Knex.Transaction,
  input: FindStrongKeyAssetMatchInput
): Promise<StrongKeyAssetMatchResult>;
```

### Normalization rules & OEM placeholder blocklist

1. **Serial normalization** (aligned with `packages/assets/src/lib/custody/receiveEquipment.ts:95` -> `packages/assets/src/lib/assetMatchResolver.ts:113-117,565`):
   - `normalizeAssetSerial(value)`: if `typeof value !== 'string'`, return `null`; otherwise `const trimmed = value.trim(); return trimmed.length > 0 ? trimmed.toLowerCase() : null;`.
   - SQL comparison on `assets.serial_number` uses the exact same canonicalization as `assetMatchResolver.ts:565`:
     `LOWER(BTRIM(a.serial_number, E' \t\r\n')) = ?`
   - `normalizeStrongAssetSerial(value)`: runs `normalizeAssetSerial(value)` and returns `null` if `isPlaceholderAssetSerial(normalized)` is `true`.

2. **OEM / generic / placeholder serial blocklist (`isPlaceholderAssetSerial`)**:
   - Compute `normalized = normalizeAssetSerial(value)`. If `!normalized`, return `true`.
   - Collapse internal whitespace (`collapsed = normalized.replace(/\s+/g, ' ')`) and reject exact matches against known OEM/DMI/BIOS placeholders:
     - `'to be filled by o.e.m.'`, `'to be filled by o.e.m'`, `'to be filled by oem'`, `'filled by o.e.m.'`
     - `'default string'`, `'system serial number'`, `'chassis serial number'`, `'board serial number'`, `'base board serial number'`, `'mb-1234567890'`, `'asset-1234567890'`
     - `'none'`, `'n/a'`, `'na'`, `'null'`, `'nil'`, `'unknown'`, `'unavailable'`, `'not specified'`, `'not available'`, `'not applicable'`, `'empty'`, `'invalid'`, `'tbd'`, `'pending'`, `'test'`, `'serial'`, `'serialnumber'`, `'serial number'`, `'oem'`, `'default'`
     - Sequential dummy strings: `'0123456789'`, `'1234567890'`, `'123456789'`, `'123456'`, `'12345'`
   - Strip separators (`stripped = normalized.replace(/[-_.\s:/\\]+/g, '')`):
     - Reject if `stripped.length < 2` (covers blank, punctuation-only like `'-'` / `'--'` / `'---'`, and single-char noise like `'0'` / `'x'` while preserving real short identifiers like `'sn-1'` -> `'sn1'`).
     - Reject if all remaining characters are identical: `/^(.)\1*$/u.test(stripped)` (covers `'00000000'`, `'00000000-0000-0000-0000-000000000000'`, `'ffffffff'`, `'xxxxxxxx'`, `'11111111'`, `'99999999'`, `'********'`).
   - Note: `isPlaceholderAssetSerial` runs **before** any DB query. Even if a manual asset was mistakenly saved with `'To Be Filled By O.E.M.'` or `'00000000'`, RMM sync will never query or auto-match on it.

3. **Asset tag normalization** (aligned with `shared/services/assetNumbering.ts:18-27` and `assetMatchResolver.ts:202-206,577`):
   - `normalizeStrongAssetTag(value)`: if `typeof value !== 'string'`, return `null`; call `normalizeAssetTag(value.trim())` (`value.replace(/^ +| +$/g, '').replace(/[a-z]/g, l => l.toUpperCase())` after `.trim()` so tabs/newlines are also trimmed); return `null` if empty.
   - SQL comparison on `assets` uses `effectiveAssetTagSql()` from `shared/services/assetNumbering.ts:25-27`:
     `"(CASE WHEN a.asset_tag_managed THEN a.asset_tag_normalized ELSE NULLIF(translate(btrim(a.asset_tag), 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'), '') END)"`
   - **Synthetic provider-key guard (`strongAssetTagFromSnapshot`)**:
     - As documented in `shared/rmm/sharedAssetIngestionService.ts:666-668`, several RMM mappers populate `snapshot.assetTag` with synthetic provider-scoped IDs (`tanium:<id>`, `datto:<uid>`, `unifi:<id>`, `levelio:...`).
     - `strongAssetTagFromSnapshot({ provider, assetTag })` rejects any value whose trimmed lowercase form starts with `${provider.toLowerCase()}:` (or any known RMM provider prefix `ninjaone:`, `tacticalrmm:`, `xcitium:`, `action1:`, `tanium:`, `levelio:`, `unifi:`, `datto:`, `connectwise_automate:`, `huntress:`), returning `null` so synthetic IDs are never used as physical asset tag match keys.
     - NinjaOne's `generateAssetTag(device)` (`ee/server/src/lib/integrations/ninjaone/mappers/deviceMapper.ts:169-175`) produces synthetic `NINJA-${serial}` / `NINJA-${id}` strings; NinjaOne sync must **not** pass `generateAssetTag(device)` to `findStrongKeyAssetMatch`.

---

## 2. Candidate Query & Guardrails

### Key evaluation order

1. **Key 1 — `serial` (`normalizeStrongAssetSerial(input.serialNumber)`)**:
   - If non-null, query eligible candidates matching `LOWER(BTRIM(a.serial_number, E' \t\r\n')) = ?`.
   - If **1** row matches -> return `{ outcome: 'matched', matchKey: 'serial', assetId, normalizedKey }`.
   - If **2+** rows match -> **stop immediately** and return `{ outcome: 'ambiguous', matchKey: 'serial', normalizedKey, candidateAssetIds }`. Never fall through to `asset_tag` after a serial ambiguity.
   - If **0** rows match (or serial was null/blocklisted) -> proceed to Key 2.
2. **Key 2 — `asset_tag` (`normalizeStrongAssetTag(input.assetTag)`)**:
   - Only runs when Key 1 yielded 0 matches or no valid serial was provided.
   - If non-null, query eligible candidates matching `${effectiveAssetTagSql('a')} = ?`.
   - If **1** row matches -> return `{ outcome: 'matched', matchKey: 'asset_tag', assetId, normalizedKey }`.
   - If **2+** rows match -> return `{ outcome: 'ambiguous', matchKey: 'asset_tag', normalizedKey, candidateAssetIds }`.
   - Otherwise -> return `{ outcome: 'none' }`.

### Eligibility predicates (applied to every candidate query)

1. **Same tenant & same client**:
   - Query via `tenantDb(conn, tenant).table('assets as a')` (Citus shard key `tenant` always bound).
   - If `!input.clientId` (trimmed non-empty UUID), return `{ outcome: 'none' }` immediately.
   - Filter `where('a.client_id', clientId)`. Never match cross-client assets or assets with `client_id IS NULL`.
2. **Non-retired status**:
   - Exclude built-in retired slug case-insensitively: `whereRaw("LOWER(COALESCE(a.status, '')) <> 'retired'")`.
   - Exclude any custom archived status in `asset_statuses` (`server/migrations/20261009121000_create_asset_statuses.cjs:28,54`, matching `shared/lib/assets/assetConditions.ts:185-198`):
     ```sql
     NOT EXISTS (
       SELECT 1 FROM asset_statuses s
       WHERE s.tenant = a.tenant
         AND s.slug = a.status
         AND s.kind = 'archived'
     )
     ```
   - Note: `inactive` (`kind = 'undeployable'`), `held_by_msp` (`kind = 'pending'`), `maintenance` (`kind = 'pending'`), `in_stock` (`kind = 'deployable'`), and `active` (`kind = 'deployable'`) remain eligible — only `retired` / `kind = 'archived'` are excluded.
3. **Unmapped (never steal mapped assets — same OR different RMM provider)**:
   - Both conditions must hold for an asset to be considered unmapped:
     - **Base table columns unmapped**:
       `a.rmm_provider IS NULL AND a.rmm_device_id IS NULL`
       Why both? Inbound webhook RMM ingestion (`sharedAssetIngestionService.ts:585-588`) sets `rmm_provider` while leaving `rmm_device_id = null`, and native providers set both. Also `assets.rmm_provider` / `assets.rmm_device_id` are single-valued columns overwritten by every sync (`sharedAssetIngestionService.ts:585-588`, `deviceSync.ts:822-824`, `syncEngine.ts:776-778`), and remote-control actions read `assets.rmm_provider` + `assets.rmm_device_id` (`syncEngine.ts:1541`). Allowing a second RMM provider to match an already-RMM-mapped asset would steal/overwrite `rmm_provider`/`rmm_device_id` and break the first provider's device identity.
     - **No active RMM or same-integration mapping row in `tenant_external_entity_mappings`**:
       ```sql
       NOT EXISTS (
         SELECT 1 FROM tenant_external_entity_mappings m
         WHERE m.tenant = a.tenant
           AND m.alga_entity_type = 'asset'
           AND m.alga_entity_id = a.asset_id::text
           AND m.deleted_at IS NULL
           AND (
             m.integration_type = ?
             OR m.integration_type = ANY(?)
             OR m.integration_type LIKE 'asset:%'
           )
       )
       ```
       where `m.integration_type = ?` is the incoming `integrationType`, `ANY(?)` is the set of known RMM providers (`ninjaone`, `tacticalrmm`, `xcitium`, `action1`, `tanium`, `levelio`, `unifi`, `datto`, `connectwise_automate`, `huntress`), and `asset:%` covers inbound RMM webhook namespaces (`shared/inboundWebhooks/assetMappingNamespace.ts:6`).
     - **Clarification on non-RMM mappings (e.g., Hudu)**: `ee/server/src/lib/integrations/hudu/assetMapping.ts:5-6` stores `integration_type = 'hudu'`, `alga_entity_type = 'asset'` in `tenant_external_entity_mappings` with `assets.rmm_provider = null`. Scoping the `NOT EXISTS` predicate to the incoming `integrationType` + RMM providers/`asset:%` allows an asset documented in Hudu (with no RMM mapping) to auto-match when an RMM agent is later installed, while strictly refusing to steal any asset mapped to the same or a different RMM provider.
     - **Clarification on unlinked vs. RMM-deleted mappings**: Manually unlinked mappings set `deleted_at` (`20261027130000_exclude_tombstones_from_external_mapping_unique_indexes.cjs:4`) and are ignored (`m.deleted_at IS NULL`); note that if an unlinked asset still has stale `rmm_provider`/`rmm_device_id`, `a.rmm_provider IS NULL AND a.rmm_device_id IS NULL` errs on the safe side (or unlink clears them). Devices deleted in RMM keep `deleted_at IS NULL` and set `assets.status = 'retired'`, which is already excluded by the non-retired check.
4. **Locking & determinism**:
   - When `forUpdate: true` inside a transaction, apply `.forUpdate()` (only on the candidate select — never combine `FOR UPDATE` with aggregate `COUNT(*)`; select `a.asset_id` ordered by `a.asset_id`, `limit(2)` is NOT safe if we want full `candidateAssetIds` for ambiguity logging, or `limit(10)` is bounded and sufficient for both exact-1 detection and logging). Selecting up to 10 matching `asset_id`s with `forUpdate()` gives deterministic conflict logging without unbounded memory.

---

## 3. Explicitly Excluded Keys

- **Hostname / asset name**: Must **never** be queried or matched by `strongKeyAssetMatcher.ts` or any unattended RMM sync path (`assets.name`, `attributes.hostname`, `server_assets.system_info.hostname`, `workstation_assets.system_info.hostname`).
- **MAC address**: Must **never** be queried or matched by `strongKeyAssetMatcher.ts` or any unattended RMM sync path (`attributes`, `server_assets.network_interfaces`, `workstation_assets.system_info`, `asset_facts`, `stock_units.mac_address`).
- **`packages/assets/src/lib/assetMatchResolver.ts`**: Keeps its existing `DEFAULT_ASSET_MATCH_KEYS` (`['serial', 'mac', 'asset_tag', 'hostname_or_name']`) for interactive/migration callers; RMM sync never imports or calls it.

---

## 4. Wiring Points, Transaction Safety & Manual-Data Preservation

### Preserving manual fields & custody history when attaching an RMM mapping

When strong-key matching finds an existing unmapped manual asset, **initial attachment is NOT a full RMM overwrite**:

- **Never overwrite**:
  - `client_id`, `status` (e.g., `held_by_msp`, `in_stock`, `maintenance`, `active`, `inactive`), `ownership`, `asset_tag`, `asset_tag_normalized`, `asset_tag_managed`, `asset_tag_legacy_exempt`
  - `name` when existing `name` is non-empty (`String(existing.name ?? '').trim().length > 0`)
  - `location` when existing `location` is non-empty
  - `serial_number` when existing `serial_number` is non-empty (critical when matched on `asset_tag` and RMM omits or sends a placeholder serial)
  - `manufacturer`, `model`, `warranty_end_date` when already populated on the asset
  - `asset_type` when existing `asset_type` is already specific (only upgrade from `'unknown'` when incoming `assetType !== 'unknown'`)
  - `contact_name_id`, `location_id`, `billing_profile_id`, `stock_unit_id`, `purchase_date`, `purchase_cost`, `purchase_cost_currency`, `vendor_id`, `notes_document_id`, `attributes`
  - Existing rows in `asset_custody`, `asset_custody_events`, `asset_associations`, `asset_history`, and `document_associations`
- **Fields written on attach**:
  - `rmm_provider`, `rmm_device_id` (`inbound ? null : externalDeviceId`), `rmm_organization_id` (`inbound ? null : externalScopeId`)
  - Connectivity/sync columns: `agent_status`, `last_seen_at`, `last_rmm_sync_at`
  - Missing-only hardware backfill: `serial_number` (only if existing is blank/placeholder and incoming normalized serial is valid), `manufacturer`/`model`/`warranty_end_date` (only if existing is null/blank)
  - Extension table upsert (`workstation_assets` / `server_assets` / `network_device_assets`) for the effective `asset_type`
  - `applyRmmSignedInUserAssignment` (already respects existing `manual`/`api`/`bundle`/`import` assignments per `shared/rmm/autoAssignFromSignedInUser.ts:24,76-82`)
  - Insert row into `tenant_external_entity_mappings` (`sync_status: 'synced'`, `last_synced_at`, `metadata`)

### Path A: `shared/rmm/sharedAssetIngestionService.ts`

- **Exact wiring location**: Inside `withTransaction` in `ingestNormalizedRmmDeviceSnapshot` (`shared/rmm/sharedAssetIngestionService.ts:458-731`):
  - Keep lines 478–514 (`exactAssetMapping`, `anyRealmMapping`, and early `deleted`/`tombstoned` skip) unchanged: a tombstone/deleted snapshot for an unmapped device must still return `{ action: 'skipped', error: 'No existing mapping to mark as deleted' }` and never auto-match a manual asset.
  - Keep lines 519–548 (lookup via `existingMapping.alga_entity_id` and fallback via `{ rmm_provider, rmm_device_id }`).
  - Expand the `existingAsset` `select` list (lines 522, 533) and matched-asset `select` to include `'name'`, `'location'`, `'serial_number'`, `'manufacturer'`, `'model'`, `'warranty_end_date'`, `'status'`.
  - **At lines 573–575** (after `resolvedClientId` is resolved at lines 571–572, when `!existingAsset` and `resolvedClientId` is present):
    1. If `!inbound` and `!ordered`, call `lockDeviceIntegration(db, snapshot)` (lines 69–76) before strong-key matching / creation so concurrent syncs for the same integration (for example, a Datto/Level.io webhook racing with a scheduled full sync) serialize cleanly just as `ordered` snapshots already do.
    2. Re-check `exactAssetMapping` / `{ rmm_provider, rmm_device_id }` if lock was newly acquired, then call:
       ```ts
       const strongMatch = await findStrongKeyAssetMatch(trx, {
         tenant,
         clientId: resolvedClientId,
         integrationType,
         serialNumber: snapshot.serialNumber,
         assetTag: strongAssetTagFromSnapshot(snapshot),
         forUpdate: true,
       });
       ```
    3. If `strongMatch.outcome === 'ambiguous'`: log warning via `logger.warn` (`@alga-psa/core/logger`) with `{ tenant, provider: snapshot.provider, integrationType, externalDeviceId: snapshot.externalDeviceId, clientId: resolvedClientId, matchKey: strongMatch.matchKey, candidateAssetIds: strongMatch.candidateAssetIds }` and proceed to normal creation (lines 665–730).
    4. If `strongMatch.outcome === 'matched'`: load the locked `assets` row (`forUpdate()`), set `matchedByStrongKey = true`, and enter the update/attach branch (lines 575–655) using a non-destructive `buildStrongKeyAttachPatch(existingAsset, snapshot, connectivityPatch, now)` instead of overwriting `name`/`location`/`serial_number`/`asset_type`/`manufacturer`/`model`/`warranty_end_date`. Insert the `tenant_external_entity_mappings` row (lines 637–647) and return `{ externalDeviceId: snapshot.externalDeviceId, assetId, action: 'updated' }`.

### Path B: NinjaOne sync (`ee/server/src/lib/integrations/ninjaone/sync/syncEngine.ts`)

- **All entry points covered**:
  - `runFullSync` -> `processBatch` (lines 292, 663–738)
  - `runIncrementalSync` -> `processBatch` (lines 502, 663–738)
  - `syncDevice` (lines 587–651, also called by `ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler.ts:404,427,512,597` and `syncSingleDevice` at line 1511)
- **Exact wiring location**:
  - Extract a single transactional helper method on `NinjaOneSyncEngine`:
    `private async linkOrCreateAsset(device: NinjaOneDeviceDetail, mapping: RmmOrganizationMapping): Promise<{ asset: Asset; action: 'created' | 'updated' }>`
  - Replace the unmapped branch in **`syncDevice`** (`syncEngine.ts:623-627`) and **`processBatch`** (`syncEngine.ts:703-725`) so both call `linkOrCreateAsset(deviceDetail, mapping)` (and emit `emitDeviceUpdatedEvent` when `action === 'updated'` vs `emitDeviceCreatedEvent` when `action === 'created'`).
  - Inside `linkOrCreateAsset`, open `withTransaction(this.knex!, async (trx) => { ... })`:
    1. Lock `rmm_integrations` row `{ integration_id: this.integrationId, provider: 'ninjaone' }` with `.forUpdate()` to serialize concurrent webhook (`syncDevice`) and scheduled/manual (`processBatch`) runs.
    2. Re-check `tenant_external_entity_mappings` inside `trx` (`{ integration_type: 'ninjaone', alga_entity_type: 'asset', external_entity_id: String(device.id) }` with `deleted_at IS NULL`, `.forUpdate()`) AND `assets` where `{ rmm_provider: 'ninjaone', rmm_device_id: String(device.id) }`. If found (e.g., race with another worker or non-active status), delegate to `updateExistingAssetInTransaction` rather than creating a duplicate or hitting `23505`.
    3. Call `findStrongKeyAssetMatch(trx, { tenant: this.tenantId, clientId: mapping.client_id!, integrationType: 'ninjaone', serialNumber: device.system?.serialNumber || device.system?.biosSerialNumber || null, assetTag: null, forUpdate: true })`.
       - Never pass `generateAssetTag(device)` (`deviceMapper.ts:169-175`), because it fabricates `NINJA-<serial|id>`.
    4. If `outcome === 'matched'`: run `attachNinjaOneMappingInTransaction(trx, strongMatch.assetId, device, mapping, strongMatch.matchKey)` which:
       - Preserves manual `name`, `location`, `serial_number` (if non-empty), `asset_type` (if not `'unknown'`), `status`, `client_id`, `asset_tag`, `manufacturer`/`model`, `ownership`, and custody history.
       - Writes `rmm_provider: 'ninjaone'`, `rmm_device_id: String(device.id)`, `rmm_organization_id: String(device.organizationId)`, `agent_status`, `last_seen_at`, `last_rmm_sync_at`, `updated_at`, plus missing-only `serial_number`/`manufacturer`/`model`.
       - Upserts extension row (`workstation_assets` / `server_assets` / `network_device_assets`), runs `applyRmmSignedInUserAssignment`, inserts `tenant_external_entity_mappings`, and records `asset_history` (`change_type: 'updated'`, `changes: { source: 'ninjaone_sync', action: 'auto_matched', match_key: strongMatch.matchKey, device_id: device.id, integration_id: this.integrationId }`).
       - Returns `{ asset, action: 'updated' }`.
    5. If `outcome === 'ambiguous'`: log `logger.warn` with `{ tenantId: this.tenantId, integrationId: this.integrationId, deviceId: device.id, clientId: mapping.client_id, matchKey: strongMatch.matchKey, candidateAssetIds: strongMatch.candidateAssetIds }` and proceed to `createNewAssetInTransaction(trx, device, mapping)`.
    6. If `outcome === 'none'`: run `createNewAssetInTransaction(trx, device, mapping)` and return `{ asset, action: 'created' }`.
- **Important related bug in `findAssetByDeviceId` (`syncEngine.ts:1099-1124`)**:
  - Line 1118 currently filters `'a.status': 'active'`. Once an unmapped manual asset with status `'held_by_msp'` or `'inactive'` is linked to NinjaOne (preserving its `status`), the **next** sync's `findAssetByDeviceId` would miss it because `status !== 'active'`, fall into `linkOrCreateAsset`, see the active `tenant_external_entity_mappings` row, and either fail or misclassify.
  - Fix in the same change: remove `'a.status': 'active'` from `findAssetByDeviceId` (or exclude only `'retired'` / check mapping existence regardless of status in `findAssetByDeviceId`, matching `sharedAssetIngestionService.ts` and `tacticalrmm/deviceSync.ts` which never require `status === 'active'` for mapped updates and preserve human-owned `status` per FR-B6).

### Path C: TacticalRMM sync (`packages/integrations/src/lib/rmm/tacticalrmm/deviceSync.ts`)

- **Exact wiring location**: In `runTacticalRmmDeviceSync` (`deviceSync.ts:713-872`), specifically around lines 726–811 (`if (!mapping?.alga_entity_id)`):
  - Currently, lines 726–808 perform mapping lookup (`knex`), `createTacticalAssetRecord` (its own `withTransaction`), `assets.update`, `upsertTacticalAssetExtension`, `applyRmmSignedInUserAssignment`, and `tenant_external_entity_mappings.insert` as separate autocommit statements.
  - Wrap the per-agent sync block (lines 726–868) inside `withTransaction(knex, async (trx) => { ... })`:
    1. Lock `rmm_integrations` row `{ integration_id: integration.integration_id, provider: PROVIDER }` with `.forUpdate()` to serialize concurrent full/incremental runs or simultaneous agents.
    2. Re-read `tenant_external_entity_mappings` inside `trx` (`forUpdate()`) and also check `assets` by `{ rmm_provider: PROVIDER, rmm_device_id: agentId }`.
    3. When unmapped:
       - Extract `hardware = extractHardware(agent)` (uses `agent.serial_number ?? agent.serial ?? wmi.serialnumber ?? wmi.bios...`).
       - Extract optional physical tag if provided: `const candidateAssetTag = typeof agent?.asset_tag === 'string' ? agent.asset_tag : typeof agent?.assetTag === 'string' ? agent.assetTag : null;` (Tactical's standard `/beta/v1/agent/` payload does not include an asset tag, so this is normally `null` unless supplied).
       - Call:
         ```ts
         const strongMatch = await findStrongKeyAssetMatch(trx, {
           tenant,
           clientId: algaClientId,
           integrationType: PROVIDER,
           serialNumber: hardware.serial_number,
           assetTag: candidateAssetTag,
           forUpdate: true,
         });
         ```
       - If `strongMatch.outcome === 'matched'`:
         - Read the locked `assets` row (`forUpdate()`), preserve manual `name`, `location`, `serial_number` (if non-empty), `asset_type` (only upgrade from `'unknown'`), `manufacturer`, `model`, `status`, `client_id`, `asset_tag`, `ownership`, and custody history.
         - Update `assets` with `rmm_provider: PROVIDER`, `rmm_device_id: agentId`, `rmm_organization_id: externalOrgId`, `agent_status: status`, `last_seen_at`, `last_rmm_sync_at`, plus missing-only `serial_number`/`manufacturer`/`model`.
         - Run `upsertTacticalAssetExtension(trx, ...)`, `applyRmmSignedInUserAssignment(trx, ...)`, and insert into `tenant_external_entity_mappings`.
         - Increment `updated += 1` (do **not** increment `created`).
       - If `strongMatch.outcome === 'ambiguous'`:
         - Log warning (`logger.warn` from `@alga-psa/core/logger`) with `{ tenant, integrationId: integration.integration_id, agentId, clientId: algaClientId, matchKey: strongMatch.matchKey, candidateAssetIds: strongMatch.candidateAssetIds }` and fall through to `createTacticalAssetRecordInTrx(trx, ...)` + mapping insert (`created += 1`).
       - If `strongMatch.outcome === 'none'`:
         - Proceed with `createTacticalAssetRecordInTrx(trx, ...)` + mapping insert (`created += 1`).
- **Note on `packages/integrations/src/lib/rmm/tacticalrmm/syncSingleAgent.ts`**:
  - `syncTacticalSingleAgentForTenant` (lines 67–75) only refreshes already-mapped agents (triggered by alert webhooks or asset-detail refresh) and intentionally returns `{ updated: false, assetId: null }` when unmapped. Keep this contract unchanged (do not create or auto-match new assets from alert-only single-agent refresh).

### Race & Concurrency Summary

- All three paths perform `lookup mapping -> strong-key match -> attach or create -> insert mapping` inside a **single DB transaction** guarded by:
  1. `rmm_integrations` row lock (`forUpdate()`) per tenant/integration — serializes concurrent full sync, incremental sync, and device webhook runs, and prevents two devices in the same fleet from racing to match the same manual asset.
  2. Candidate `assets` row lock (`forUpdate()`) — serializes against concurrent manual edits or custody intake (`receiveEquipment.ts`).
  3. Existing DB unique indexes on `tenant_external_entity_mappings` (`idx_unique_external_mapping` and `idx_unique_alga_mapping`) as the final backstop against duplicate mappings.

---

## 5. Schema, Index & Migration Considerations

- **No schema or migration changes are required** for correctness:
  - `assets` already stores `tenant`, `client_id`, `status`, `serial_number`, `asset_tag`, `asset_tag_normalized`, `asset_tag_managed`, `rmm_provider`, `rmm_device_id`, `rmm_organization_id`.
  - `assets_tenant_asset_tag_normalized_idx` already indexes `(tenant, asset_tag_normalized) WHERE asset_tag_normalized IS NOT NULL` (`server/migrations/20261109130000_asset_numbering_and_label_intake.cjs:94`).
  - `tenant_external_entity_mappings` already has `idx_unique_external_mapping` (partial on `deleted_at IS NULL` per `20261027130000_exclude_tombstones_from_external_mapping_unique_indexes.cjs`) and `idx_unique_alga_mapping` (`20260830120000_tighten_accounting_mapping_realm.cjs`).
- **Optional performance follow-up (if needed for very large tenants)**:
  - `assets.serial_number` currently has no dedicated index (`20241112031330_create_asset_management_tables.cjs:25`), and `tenant_external_entity_mappings` has no index leading with `(tenant, alga_entity_type, alga_entity_id)`.
  - If a migration is ever added during implementation:
    - Include `tenant` as the leading index column for Citus colocation/routing.
    - Use `CREATE INDEX CONCURRENTLY IF NOT EXISTS` with `exports.config = { transaction: false }`.
    - Generate the migration filename timestamp at implementation time using current UTC time (`date -u +%Y%m%d%H%M%S`), never a rounded-up or future-dated timestamp.

---

## 6. Out of Scope

- Manual or automated asset merging / deduplication of already-created duplicate assets (append-only `asset_custody_events` FKs make merge separate high-effort work).
- Fuzzy or heuristic matching on hostname, display name, FQDN, NetBIOS name, or MAC address in unattended RMM sync.
- Enabling `assetMatchResolver.ts` fallbacks (`mac`, `hostname_or_name`) in RMM sync.
- Changing `receiveEquipment.ts` or interactive asset-match conflict UX.
- Creating unmapped assets from `syncSingleAgent.ts` (TacticalRMM alert-webhook refresh).

---

## 7. Test Plan

### A. Unit + DB integration tests for `shared/rmm/strongKeyAssetMatcher.ts`

Files:
- `shared/rmm/__tests__/strongKeyAssetMatcher.test.ts` (pure normalizer/blocklist + query contract tests)
- `server/src/test/integration/rmm/rmmStrongKeyAssetMatch.db.test.ts` (real PostgreSQL Citus-compatible queries against `assets`, `asset_statuses`, `asset_custody`, `asset_custody_events`, `tenant_external_entity_mappings`)

Cases:
1. **Serial normalization alignment**: trims spaces/tabs/newlines and lowercases, matching `normalizeAssetSerial` / `receiveEquipment.ts`.
2. **Asset-tag fallback & normalization**: when serial is null/blank/blocklisted or has 0 serial matches, matches on normalized `asset_tag` (`effectiveAssetTagSql()` / `asset_tag_normalized`, case-insensitive trim); ignores synthetic `${provider}:...` tags.
3. **Serial priority**: when serial matches Asset A and assetTag matches Asset B, returns Asset A (`matchKey: 'serial'`).
4. **Placeholder serial blocklist**: rejects `''`, `'   '`, `null`, `undefined`, `'To Be Filled By O.E.M.'`, `'to be filled by oem'`, `'Default string'`, `'None'`, `'N/A'`, `'NA'`, `'Unknown'`, `'System Serial Number'`, `'00000000'`, `'00000000-0000-0000-0000-000000000000'`, `'FFFFFFFF'`, `'XXXXXXXX'`, `'----'`, `'0'`, `'1234567890'`.
5. **Ambiguous match skip**: 2+ eligible assets with same normalized serial returns `{ outcome: 'ambiguous', matchKey: 'serial', candidateAssetIds }` and does **not** fall back to `asset_tag`; 2+ with same asset tag returns `{ outcome: 'ambiguous', matchKey: 'asset_tag' }`.
6. **Status protection**: excludes `status = 'retired'` (any case) and custom `asset_statuses` with `kind = 'archived'`; allows `active`, `inactive`, `held_by_msp`, `in_stock`, `maintenance`.
7. **Client & tenant isolation**: excludes assets on other clients or `client_id IS NULL` and other tenants.
8. **Mapped-asset protection**: excludes assets with `rmm_provider IS NOT NULL` or `rmm_device_id IS NOT NULL`, or an active (`deleted_at IS NULL`) `tenant_external_entity_mappings` row for the same provider OR another RMM provider (`ninjaone`, `tacticalrmm`, `datto`, `asset:...`); allows assets that only have a non-RMM `hudu` mapping (when `rmm_provider` is null) or only a tombstoned (`deleted_at IS NOT NULL`) mapping.
9. **Excluded keys**: identical `name`, `hostname`, or `macAddress` with no matching serial/asset_tag returns `{ outcome: 'none' }`.

### B. `sharedAssetIngestionService.ts` tests

File: `packages/integrations/src/lib/rmm/sharedAssetIngestionService.test.ts` (+ DB-backed test in `server/src/test/integration/rmm/rmmStrongKeyAssetMatch.db.test.ts`)

Cases:
1. Unmapped manual asset (`status: 'held_by_msp'`, custom `name`, `location`, `manufacturer`, `asset_tag`, open `asset_custody` + `asset_custody_events`) matched by normalized serial -> attaches mapping + `rmm_provider`/`rmm_device_id`, returns `action: 'updated'`, preserves `name`, `location`, `status`, `asset_tag`, `client_id`, and custody rows; second sync resolves via `exactAssetMapping`.
2. Asset-tag fallback when serial missing/blocklisted (and synthetic `tanium:device_1` ignored).
3. Blocklisted serial (`'To Be Filled By O.E.M.'`, `'00000000'`) creates new asset instead of linking manual asset with same placeholder serial.
4. Ambiguous serial (2 manual assets) logs warning and creates new asset.
5. Retired / cross-client / already-mapped-to-other-provider assets are not linked or overwritten; creates new asset.
6. Identical hostname (`displayName`) or MAC address only creates new asset.
7. `lifecycleState: 'deleted' | 'tombstoned'` with unmapped device still returns `skipped` without touching manual assets.

### C. NinjaOne sync tests

File: `ee/server/src/__tests__/unit/integrations/ninjaOneStrongKeyMatch.test.ts` (covering `NinjaOneSyncEngine` `runFullSync`, `runIncrementalSync`, and `syncDevice`)

Cases:
1. Matches manual asset on `system.serialNumber` and `system.biosSerialNumber` fallback (case/whitespace normalized) across both `processBatch` and `syncDevice`; attaches `tenant_external_entity_mappings` (`ninjaone`) + `rmm_provider`/`rmm_device_id`; preserves `name`, `location`, `status` (including `'held_by_msp'`), `asset_tag`, and custody records; second sync updates via `findAssetByDeviceId` without creating a duplicate or hitting `23505`.
2. Synthetic `generateAssetTag` (`NINJA-...`) is never used to match `asset_tag`.
3. Placeholder serials (`'Default string'`, `'To Be Filled By O.E.M.'`, `'None'`, `'00000000'`) create a new asset.
4. Ambiguous 2+ serial match logs warning and creates a new asset.
5. Retired, cross-client, and already-mapped (same or different RMM provider) assets are never matched or overwritten.
6. Matching `displayName` / `systemName` / `dnsName` or `networkInterfaces[].macAddress` only creates a new asset.

### D. TacticalRMM sync tests

File: `server/src/test/unit/tacticalrmm/tacticalDeviceSync.strongKeyMatch.test.ts` (and keep `tacticalDeviceSync.fullSync.test.ts` green)

Cases:
1. Matches manual asset on direct `serial_number`/`serial` and WMI `wmi_detail.bios[0].SerialNumber` / `wmi_detail.serialnumber`; also verifies optional `asset_tag` fallback when provided on payload.
2. Attaches `tenant_external_entity_mappings` (`tacticalrmm`) and `rmm_provider`/`rmm_device_id`, increments `items_updated` (not `items_created`), preserves manual `name`, `location`, `status`, `asset_tag`, and custody history; subsequent sync updates via mapping.
3. Blocklisted serials, ambiguous 2+ candidates, retired, cross-client, and already-mapped assets do not auto-link (fall back to creating new asset; ambiguous logs warning).
4. Identical `hostname` / `name` or MAC addresses in `wmi_detail` never auto-match.

---

## 8. Risks & Edge Cases Observed in the Real Code

1. **Existing fake-Knex unit test builders**:
   - `packages/integrations/src/lib/rmm/sharedAssetIngestionService.test.ts:48-210` and `server/src/test/unit/tacticalrmm/tacticalDeviceSync.fullSync.test.ts:50-165` use custom in-memory `QueryBuilder` mocks that reject or misinterpret unrecognised `whereRaw` / `whereNotExists` / `join` / `forUpdate` clauses (`tacticalDeviceSync.fullSync.test.ts:92` throws `Unsupported whereRaw`, and `sharedAssetIngestionService.test.ts:78` turns every `whereRaw` into `__physical_tag`).
   - Implementation must update those fake-Knex helpers (to support `strongKeyAssetMatcher` queries, `forUpdate`, and `whereNotExists`) **and** pair them with real-Postgres DB integration tests so SQL syntax, Citus colocation, and `::text` casts are genuinely verified.
2. **`NinjaOneSyncEngine.findAssetByDeviceId` filters `'a.status': 'active'` (`syncEngine.ts:1118`)**:
   - Preserving a manual asset's status (e.g., `'held_by_msp'` or `'inactive'`) after attaching a NinjaOne mapping would cause `findAssetByDeviceId` on the next sync to return `null`, fall through to unmapped creation, and collide on `idx_unique_external_mapping` (`23505`). Removing the `'a.status': 'active'` filter in `findAssetByDeviceId` (handling mapped assets consistently with `sharedAssetIngestionService.ts` and `tacticalrmm/deviceSync.ts`) must ship in the same PR.
3. **`alga_entity_id` type mismatch (`varchar` vs `uuid`)**:
   - As noted in `ee/server/src/lib/integrations/ninjaone/sync/syncEngine.ts:1108-1110`, `tenant_external_entity_mappings.alga_entity_id` is `varchar(255)` while `assets.asset_id` is `uuid`. Every `NOT EXISTS` join/comparison in `strongKeyAssetMatcher.ts` must compare `m.alga_entity_id = a.asset_id::text` (plus `m.tenant = a.tenant` for Citus single-shard execution).
4. **Synthetic `snapshot.assetTag` strings in existing RMM mappers**:
   - `tanium:<id>`, `datto:<uid>`, `unifi:<id>`, and NinjaOne's `NINJA-<id|serial>` must never be treated as physical asset tags during strong-key matching.
5. **Subsequent sync updates vs. initial attach**:
   - On initial attach, manual fields (`name`, `location`, `serial_number`, `manufacturer`, `model`, `warranty_end_date`, `asset_type`, `status`) must remain intact. Note that existing mapped-asset update paths (`sharedAssetIngestionService.ts:580-593`, `syncEngine.ts:883-897`) still update `name`, `location`, and `serial_number` on later runs; ensure at minimum that initial attach preserves all manual fields and that TacticalRMM/NinjaOne/shared ingestion never overwrite a non-empty `serial_number` with `''` when a payload omits serial.
6. **Concurrent sync races in NinjaOne & TacticalRMM**:
   - Unlike `sharedAssetIngestionService.ts` (when `ordered`), NinjaOne `processBatch`/`syncDevice` and TacticalRMM `runTacticalRmmDeviceSync` do not currently wrap lookup + create/attach + mapping insert in one transaction with an `rmm_integrations` row lock. Adding that transaction + lock prevents duplicate asset creation or double-matching when a webhook and scheduled sync overlap.
