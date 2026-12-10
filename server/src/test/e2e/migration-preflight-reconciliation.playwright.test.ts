/**
 * T048 — Migration dry-run preview & conflict resolution UI (F104 / S9).
 *
 * Verifies `/msp/settings/import-export?migrationJobId=<id>` groups staged records
 * by planned outcome (`conflict`, `matched`, `new`, `skipped`), renders match keys,
 * target display names (never raw UUIDs), and field differences, persists per-field
 * importer-wins toggles, and keeps `#amp-run-migration-button` disabled until every
 * conflict is resolved (choose target, create new, skip).
 *
 * Written and typechecked in the draft step; NOT executed live because the app
 * server is not running during the draft step.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { buildSamplePackage } from '@alga-psa/migration-sdk';
import type { AmpPackageRows } from '@alga-psa/migration-spec';
import { MigrationStager } from '../../lib/migrations/MigrationStager';
import { MigrationPlanner } from '../../lib/migrations/MigrationPlanner';
import {
  applyTestEnvDefaults,
  createTenantAndLogin,
  createTestDbConnection,
  getBaseUrl,
} from './helpers/testSetup';

applyTestEnvDefaults();

const NS = 'snipeit:e2e-t048';
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function table(db: Knex, tenantId: string, name: string) {
  return tenantDb(db, tenantId).table(name);
}

async function grantImportExportPermissions(
  db: Knex,
  tenantId: string,
  userId: string
): Promise<void> {
  const userRole = await table(db, tenantId, 'user_roles')
    .where({ user_id: userId })
    .first('role_id');
  if (!userRole?.role_id) {
    throw new Error('Test admin user has no assigned role');
  }
  for (const action of ['read', 'manage']) {
    const permissionId = uuidv4();
    await table(db, tenantId, 'permissions').insert({
      permission_id: permissionId,
      tenant: tenantId,
      resource: 'import_export',
      action,
      msp: true,
      client: false,
    });
    await table(db, tenantId, 'role_permissions').insert({
      tenant: tenantId,
      role_id: userRole.role_id,
      permission_id: permissionId,
    });
  }
}

async function seedReconciliationJob(
  db: Knex,
  tenantId: string,
  ownerUserId: string,
  clientId: string
): Promise<{
  migrationJobId: string;
  matchedRecordId: string;
  conflictMatchRecordId: string;
  conflictCreateNewRecordId: string;
  conflictSkipRecordId: string;
  rawUuids: string[];
}> {
  await table(db, tenantId, 'asset_statuses').insert({
    tenant: tenantId,
    slug: 'active',
    label: 'Active',
    kind: 'deployable',
    display_order: 1,
    is_active: true,
    is_builtin: true,
  });

  const matchedAssetId = uuidv4();
  const dupAssetAId = uuidv4();
  const dupAssetBId = uuidv4();
  const tagOwnerAssetId = uuidv4();
  const tagOtherAssetId = uuidv4();
  const skippedAssetId = uuidv4();

  await table(db, tenantId, 'assets').insert([
    {
      tenant: tenantId,
      asset_id: matchedAssetId,
      client_id: clientId,
      name: 'RMM-WORKSTATION-01',
      asset_tag: 'OLD-TAG-01',
      asset_type: 'workstation',
      status: 'active',
      serial_number: 'SN-E2E-MATCH',
      manufacturer: 'Dell Inc.',
      model: 'Latitude 7440',
      rmm_provider: 'ninjarmm',
      rmm_device_id: 'ninja-e2e-1',
      attributes: JSON.stringify({}),
    },
    {
      tenant: tenantId,
      asset_id: dupAssetAId,
      client_id: clientId,
      name: 'RMM Competing Alpha',
      asset_tag: 'AST-COMP-A',
      asset_type: 'workstation',
      status: 'active',
      serial_number: 'SN-E2E-DUP',
      rmm_provider: 'datto',
      rmm_device_id: 'datto-a',
      attributes: JSON.stringify({}),
    },
    {
      tenant: tenantId,
      asset_id: dupAssetBId,
      client_id: clientId,
      name: 'RMM Competing Beta',
      asset_tag: 'AST-COMP-B',
      asset_type: 'workstation',
      status: 'active',
      serial_number: 'SN-E2E-DUP',
      attributes: JSON.stringify({}),
    },
    {
      tenant: tenantId,
      asset_id: tagOwnerAssetId,
      client_id: clientId,
      name: 'Existing Tag Holder',
      asset_tag: 'E2E-COLLIDE-TAG',
      asset_tag_normalized: 'E2E-COLLIDE-TAG',
      asset_tag_managed: true,
      asset_type: 'workstation',
      status: 'active',
      serial_number: 'SN-E2E-TAG-OWNER',
      attributes: JSON.stringify({}),
    },
    {
      tenant: tenantId,
      asset_id: tagOtherAssetId,
      client_id: clientId,
      name: 'Other Serial Device',
      asset_tag: 'E2E-OTHER-TAG',
      asset_tag_normalized: 'E2E-OTHER-TAG',
      asset_tag_managed: true,
      asset_type: 'workstation',
      status: 'active',
      serial_number: 'SN-E2E-UNIQUE',
      attributes: JSON.stringify({}),
    },
    {
      tenant: tenantId,
      asset_id: skippedAssetId,
      client_id: clientId,
      name: 'Already Migrated Monitor',
      asset_tag: 'E2E-SKIP-01',
      asset_type: 'workstation',
      status: 'active',
      serial_number: 'SN-E2E-SKIP',
      attributes: JSON.stringify({}),
    },
  ]);

  await table(db, tenantId, 'asset_tag_claims').insert({
    tenant: tenantId,
    normalized_tag: 'E2E-COLLIDE-TAG',
    asset_tag: 'E2E-COLLIDE-TAG',
    owner_kind: 'asset',
    owner_id: tagOwnerAssetId,
    reservation_id: null,
  });

  const priorJobId = uuidv4();
  await table(db, tenantId, 'migration_jobs').insert({
    tenant: tenantId,
    migration_job_id: priorJobId,
    owner_user_id: ownerUserId,
    source_file_name: 'prior-import.amp',
    package_sha256: 'prior-sha',
    state: 'completed',
  });
  await table(db, tenantId, 'migration_identity_mappings').insert({
    tenant: tenantId,
    namespace: NS,
    entity_type: 'assets',
    source_record_id: 'src-skip-1',
    target_entity_type: 'asset',
    target_entity_id: skippedAssetId,
    migration_job_id: priorJobId,
  });

  const migrationJobId = uuidv4();
  await table(db, tenantId, 'migration_jobs').insert({
    tenant: tenantId,
    migration_job_id: migrationJobId,
    owner_user_id: ownerUserId,
    source_file_name: 'snipeit-reconcile.amp',
    package_sha256: 'e2e-sha',
    state: 'inspecting',
  });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-e2e-t048-'));
  try {
    const pkgPath = path.join(tempDir, 'snipeit-reconcile.amp');
    const rows: AmpPackageRows = {
      assets: [
        {
          package_record_id: 'a-matched',
          source_record_id: 'src-matched-1',
          external_identifier_namespace: NS,
          name: 'Snipe-IT Workstation Name',
          asset_type_name: 'Workstation',
          asset_tag: 'SNIPE-1001',
          serial_number: 'SN-E2E-MATCH',
          manufacturer: 'Dell',
        },
        {
          package_record_id: 'a-new',
          source_record_id: 'src-new-1',
          external_identifier_namespace: NS,
          name: 'Brand New ThinkPad',
          asset_type_name: 'Workstation',
          asset_tag: 'SNIPE-NEW-1',
          serial_number: 'SN-E2E-NEW',
        },
        {
          package_record_id: 'a-skip',
          source_record_id: 'src-skip-1',
          external_identifier_namespace: NS,
          name: 'Already Migrated Monitor',
          asset_type_name: 'Workstation',
          serial_number: 'SN-E2E-SKIP',
        },
        {
          package_record_id: 'a-conflict-match',
          source_record_id: 'src-conflict-match',
          external_identifier_namespace: NS,
          name: 'Conflict Pick Target Laptop',
          asset_type_name: 'Workstation',
          serial_number: 'SN-E2E-DUP',
        },
        {
          package_record_id: 'a-conflict-create-new',
          source_record_id: 'src-conflict-new',
          external_identifier_namespace: NS,
          name: 'Conflict Create New Laptop',
          asset_type_name: 'Workstation',
          asset_tag: 'E2E-COLLIDE-TAG',
          serial_number: 'SN-E2E-UNIQUE',
        },
        {
          package_record_id: 'a-conflict-skip',
          source_record_id: 'src-conflict-skip',
          external_identifier_namespace: NS,
          name: 'Conflict Skip Laptop',
          asset_type_name: 'Workstation',
          serial_number: 'SN-E2E-DUP',
        },
      ],
    };

    buildSamplePackage(
      pkgPath,
      { package_id: `pkg-e2e-${uuidv4()}`, source_system: 'snipeit' },
      rows
    );

    const stager = new MigrationStager(db, tenantId);
    const staged = await stager.stage(migrationJobId, pkgPath);
    expect(staged.rejected).toBe(false);

    await table(db, tenantId, 'migration_jobs')
      .where({ migration_job_id: migrationJobId })
      .update({
        configuration: JSON.stringify({
          defaultClientId: clientId,
          assets: { assetTypeMapping: { Workstation: 'workstation' } },
        }),
      });

    const preflight = await new MigrationPlanner(db, tenantId).preflight(migrationJobId);
    expect(preflight.state).toBe('blocked');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  const stagedRows = await table(db, tenantId, 'migration_staged_records')
    .where({ migration_job_id: migrationJobId })
    .select('migration_staged_record_id', 'package_record_id');
  const idByPkg = new Map<string, string>(
    stagedRows.map((row: { package_record_id: string; migration_staged_record_id: string }) => [
      row.package_record_id,
      row.migration_staged_record_id,
    ])
  );

  return {
    migrationJobId,
    matchedRecordId: idByPkg.get('a-matched')!,
    conflictMatchRecordId: idByPkg.get('a-conflict-match')!,
    conflictCreateNewRecordId: idByPkg.get('a-conflict-create-new')!,
    conflictSkipRecordId: idByPkg.get('a-conflict-skip')!,
    rawUuids: [
      matchedAssetId,
      dupAssetAId,
      dupAssetBId,
      tagOwnerAssetId,
      tagOtherAssetId,
      skippedAssetId,
    ],
  };
}

test.describe('Migration dry-run preview & conflict resolution (T048)', () => {
  test('groups outcomes, persists importer-wins toggle, and gates Run migration until all conflicts are resolved', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();

    try {
      const tenantData = await createTenantAndLogin(db, page, {
        companyName: `Preflight E2E ${uuidv4().slice(0, 6)}`,
      });
      const tenantId = tenantData.tenant.tenantId;
      await grantImportExportPermissions(db, tenantId, tenantData.adminUser.userId);

      const seeded = await seedReconciliationJob(
        db,
        tenantId,
        tenantData.adminUser.userId,
        tenantData.client!.clientId
      );

      await page.goto(
        `${getBaseUrl()}/msp/settings/import-export?migrationJobId=${seeded.migrationJobId}`,
        { waitUntil: 'domcontentloaded', timeout: 60_000 }
      );

      const preview = page.getByTestId('amp-preflight-reconciliation-preview');
      await expect(preview).toBeVisible({ timeout: 30_000 });

      // Outcome tabs show exact counts and default to Conflicts.
      await expect(page.locator('#amp-preflight-tab-conflict')).toContainText('3');
      await expect(page.locator('#amp-preflight-tab-matched')).toContainText('1');
      await expect(page.locator('#amp-preflight-tab-new')).toContainText('1');
      await expect(page.locator('#amp-preflight-tab-skipped')).toContainText('1');

      // Apply button is strictly disabled while conflicts remain.
      const runMigrationButton = page.locator('#amp-run-migration-button');
      await expect(runMigrationButton).toBeDisabled();
      await expect(page.getByTestId('amp-preflight-conflicts-blocking-message')).toBeVisible();

      // Conflict rows show display names and match keys, never raw UUIDs.
      await expect(preview).toContainText('Conflict Pick Target Laptop');
      await expect(preview).toContainText('RMM Competing Alpha');
      await expect(preview).toContainText('RMM Competing Beta');
      await expect(preview).toContainText('Serial number');
      const previewText = (await preview.textContent()) ?? '';
      for (const uuid of seeded.rawUuids) {
        expect(previewText).not.toContain(uuid);
      }
      expect(previewText).not.toMatch(UUID_PATTERN);

      // Inspect Matched tab, check field differences, and persist importer-wins toggle.
      await page.locator('#amp-preflight-tab-matched').click();
      await expect(preview).toContainText('Snipe-IT Workstation Name');
      await expect(preview).toContainText('RMM-WORKSTATION-01');
      await expect(preview).toContainText('RMM-owned');
      await expect(preview).toContainText('Keep existing');

      const nameOverrideCheckbox = page.locator(
        `#amp-importer-wins-${seeded.matchedRecordId}-name`
      );
      await expect(nameOverrideCheckbox).toBeVisible();
      await nameOverrideCheckbox.check();
      await expect(nameOverrideCheckbox).toBeChecked();

      // Reload and confirm importer-wins choice persisted.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(preview).toBeVisible({ timeout: 30_000 });
      await page.locator('#amp-preflight-tab-matched').click();
      await expect(
        page.locator(`#amp-importer-wins-${seeded.matchedRecordId}-name`)
      ).toBeChecked();

      // Verify New and Skipped tabs.
      await page.locator('#amp-preflight-tab-new').click();
      await expect(preview).toContainText('Brand New ThinkPad');
      await page.locator('#amp-preflight-tab-skipped').click();
      await expect(preview).toContainText('Already Migrated Monitor');
      await expect(preview).toContainText('Already migrated');

      // Return to Conflicts tab and resolve all 3 conflicts (choose target, create new, skip).
      await page.locator('#amp-preflight-tab-conflict').click();

      // 1. Choose target on serial conflict
      await page.locator(`#amp-conflict-target-select-${seeded.conflictMatchRecordId}`).click();
      await page.getByRole('option', { name: /RMM Competing Alpha/ }).click();
      await page.locator(`#amp-conflict-match-button-${seeded.conflictMatchRecordId}`).click();
      await expect(page.locator('#amp-preflight-tab-conflict')).toContainText('2');
      await expect(runMigrationButton).toBeDisabled();

      // 2. Create new on asset_tag collision
      await page.locator(`#amp-conflict-create-new-button-${seeded.conflictCreateNewRecordId}`).click();
      await expect(page.locator('#amp-preflight-tab-conflict')).toContainText('1');
      await expect(runMigrationButton).toBeDisabled();

      // 3. Skip on remaining conflict -> 0 conflicts left -> Run migration enables!
      await page.locator(`#amp-conflict-skip-button-${seeded.conflictSkipRecordId}`).click();
      await expect(page.locator('#amp-preflight-tab-conflict')).toContainText('0');
      await expect(runMigrationButton).toBeEnabled();
    } finally {
      await db.destroy().catch(() => undefined);
    }
  });
});
