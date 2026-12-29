import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import {
  AUTHORITATIVE_RECURRENCE_STORAGE_MODEL,
  normalizeLiveRecurringStorage,
  normalizePresetRecurringStorage,
  normalizeTemplateRecurringStorage,
} from '@shared/billingClients/recurrenceStorageModel';

const repoRoot = path.resolve(import.meta.dirname, '../../../../..');

function rgFiles(pattern: string, ...paths: string[]) {
  try {
    return execFileSync('rg', ['-l', pattern, ...paths], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (error: any) {
    if (error?.status === 1) {
      return [];
    }
    throw error;
  }
}

type CadenceOwnerRow = {
  cadence_owner?: 'client' | 'contract' | null;
};

function createTemplateMigrationKnex(rows: CadenceOwnerRow[], hasCadenceOwnerColumn = false) {
  const state = {
    rows: rows.map((row) => ({ ...row })),
    addedCadenceOwnerColumn: false,
    rawCalls: [] as string[],
  };

  const knex = ((table: string) => {
    if (table !== 'contract_template_lines') {
      throw new Error(`Unexpected table access in template migration test: ${table}`);
    }

    return {
      whereNull(column: string) {
        return {
          async update(payload: Record<string, unknown>) {
            let updates = 0;
            for (const row of state.rows) {
              if ((row as Record<string, unknown>)[column] == null) {
                Object.assign(row, payload);
                updates += 1;
              }
            }
            return updates;
          },
        };
      },
    };
  }) as any;

  knex.schema = {
    hasTable: vi.fn(async (table: string) => table === 'contract_template_lines'),
    hasColumn: vi.fn(async (table: string, column: string) =>
      table === 'contract_template_lines' && column === 'cadence_owner' ? hasCadenceOwnerColumn : false,
    ),
    alterTable: vi.fn(async (_table: string, callback: (table: any) => void) => {
      const tableApi = {
        string: vi.fn(() => ({
          notNullable: vi.fn(() => ({
            defaultTo: vi.fn(() => {
              state.addedCadenceOwnerColumn = true;
            }),
          })),
        })),
        dropColumn: vi.fn(),
      };
      callback(tableApi);
    }),
  };

  knex.raw = vi.fn(async (sql: string) => {
    state.rawCalls.push(sql);
  });

  return { knex, state };
}

function createPresetMigrationKnex(rows: CadenceOwnerRow[], hasCadenceOwnerColumn = false) {
  const state = {
    rows: rows.map((row) => ({ ...row })),
    addedCadenceOwnerColumn: false,
    rawCalls: [] as string[],
    alteredToNotNull: false,
  };

  const knex = ((table: string) => {
    if (table !== 'contract_line_presets') {
      throw new Error(`Unexpected table access in preset migration test: ${table}`);
    }

    return {
      whereNull(column: string) {
        return {
          async update(payload: Record<string, unknown>) {
            let updates = 0;
            for (const row of state.rows) {
              if ((row as Record<string, unknown>)[column] == null) {
                Object.assign(row, payload);
                updates += 1;
              }
            }
            return updates;
          },
        };
      },
    };
  }) as any;

  knex.schema = {
    hasColumn: vi.fn(async (table: string, column: string) =>
      table === 'contract_line_presets' && column === 'cadence_owner' ? hasCadenceOwnerColumn : false,
    ),
    alterTable: vi.fn(async (_table: string, callback: (table: any) => void) => {
      const tableApi = {
        string: vi.fn(() => ({
          nullable: vi.fn(() => {
            state.addedCadenceOwnerColumn = true;
          }),
          notNullable: vi.fn(() => ({
            defaultTo: vi.fn(() => ({
              alter: vi.fn(() => {
                state.alteredToNotNull = true;
              }),
            })),
          })),
        })),
        dropColumn: vi.fn(),
      };
      callback(tableApi);
    }),
  };

  knex.raw = vi.fn(async (sql: string) => {
    state.rawCalls.push(sql);
  });

  return { knex, state };
}

describe('recurrence storage model contracts', () => {
  it('T241: the recurrence-storage model stays internally consistent across live lines, template lines, presets, and shared readers', () => {
    expect(AUTHORITATIVE_RECURRENCE_STORAGE_MODEL.liveContractLines.table).toBe('contract_lines');
    expect(AUTHORITATIVE_RECURRENCE_STORAGE_MODEL.templateLines.table).toBe('contract_template_lines');
    expect(AUTHORITATIVE_RECURRENCE_STORAGE_MODEL.presetDefaults.table).toBe('contract_line_presets');
    expect(AUTHORITATIVE_RECURRENCE_STORAGE_MODEL.sharedInterfaces.authoritativeShapes).toEqual(
      expect.arrayContaining(['IContractLine', 'IContractTemplateLine', 'IContractLinePreset']),
    );

    expect(normalizeLiveRecurringStorage({})).toMatchObject({
      billing_timing: 'arrears',
      cadence_owner: 'client',
    });
    expect(
      normalizeTemplateRecurringStorage({
        billing_timing: null,
      }),
    ).toMatchObject({
      billing_timing: 'arrears',
      cadence_owner: 'client',
    });
    expect(
      normalizeTemplateRecurringStorage({
        billing_timing: 'arrears',
        cadence_owner: 'contract',
      }),
    ).toMatchObject({
      billing_timing: 'arrears',
      cadence_owner: 'contract',
    });
    expect(
      normalizePresetRecurringStorage({
        billing_timing: 'advance',
      }),
    ).toMatchObject({
      billing_timing: 'advance',
      cadence_owner: 'client',
    });

    const packageTemplateModel = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/models/contractTemplate.ts'),
      'utf8',
    );
    const packagePresetModel = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/models/contractLinePreset.ts'),
      'utf8',
    );
    const packageRepository = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/repositories/contractLineRepository.ts'),
      'utf8',
    );
    const serverRepository = fs.readFileSync(
      path.join(repoRoot, 'server/src/lib/repositories/contractLineRepository.ts'),
      'utf8',
    );
    const sharedReader = fs.readFileSync(
      path.join(repoRoot, 'shared/billingClients/contractLines.ts'),
      'utf8',
    );

    expect(packageTemplateModel).toContain('normalizeTemplateRecurringStorage');
    expect(packagePresetModel).toContain('normalizePresetRecurringStorage');
    expect(packageRepository).toContain('normalizeTemplateRecurringStorage');
    expect(packageRepository).toContain('normalizeLiveRecurringStorage');
    expect(serverRepository).toContain("export * from '@alga-psa/billing/repositories/contractLineRepository'");
    expect(sharedReader).toContain('normalizeLiveRecurringStorage');
  });

  it('T244: billing_timing defaults stay standardized across wizard, custom-line, preset, template, and repository write paths', () => {
    const recurringAuthoringPolicy = fs.readFileSync(
      path.join(repoRoot, 'shared/billingClients/recurringAuthoringPolicy.ts'),
      'utf8',
    );
    const contractWizardActions = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/actions/contractWizardActions.ts'),
      'utf8',
    );
    const contractLinePresetActions = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/actions/contractLinePresetActions.ts'),
      'utf8',
    );
    const contractLineAction = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/actions/contractLineAction.ts'),
      'utf8',
    );
    const packageRepository = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/repositories/contractLineRepository.ts'),
      'utf8',
    );
    const serverRepository = fs.readFileSync(
      path.join(repoRoot, 'server/src/lib/repositories/contractLineRepository.ts'),
      'utf8',
    );
    const contractLineService = fs.readFileSync(
      path.join(repoRoot, 'server/src/lib/api/services/ContractLineService.ts'),
      'utf8',
    );

    expect(recurringAuthoringPolicy).toContain(
      "export const DEFAULT_RECURRING_AUTHORING_BILLING_TIMING: RecurringBillingTiming = 'arrears';",
    );
    expect(contractWizardActions).toContain('resolveRecurringAuthoringPolicy({');
    expect(contractLinePresetActions).toContain('resolveRecurringAuthoringPolicy({');
    expect(contractLineAction).toContain('resolveRecurringAuthoringPolicy({');
    expect(contractLineAction).toContain('normalizeTemplateRecurringStorage');
    expect(contractLineAction).toContain('normalizeLiveRecurringStorage');
    expect(packageRepository).toContain('normalizeRecurringStorageForLineType({');
    expect(packageRepository).toContain('normalizeRecurringStorageForLineType(baseLine, baseLine.contract_line_type)');
    expect(serverRepository).toContain("export * from '@alga-psa/billing/repositories/contractLineRepository'");
    expect(contractLineService).toContain('normalizeRecurringStorageForLineType({');
  });

  it('T245: legacy billing_cycle_alignment defaults stay normalized consistently across recurring write and reread paths', () => {
    expect(
      normalizeLiveRecurringStorage({
        billing_timing: 'arrears',
        cadence_owner: 'client',
      }),
    ).toMatchObject({
      billing_timing: 'arrears',
      cadence_owner: 'client',
    });

    const compatibilityHelper = fs.readFileSync(
      path.join(repoRoot, 'shared/billingClients/billingCycleAlignmentCompatibility.ts'),
      'utf8',
    );
    const contractLineAction = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/actions/contractLineAction.ts'),
      'utf8',
    );
    const contractWizardActions = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/actions/contractWizardActions.ts'),
      'utf8',
    );
    const contractLineMappingSnapshot = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/lib/billing/contractLineMappingSnapshot.ts'),
      'utf8',
    );
    const contractLineMappingActions = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/actions/contractLineMappingActions.ts'),
      'utf8',
    );
    const contractLineDialog = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/components/billing-dashboard/ContractLineDialog.tsx'),
      'utf8',
    );
    const fixedPresetConfiguration = fs.readFileSync(
      path.join(
        repoRoot,
        'packages/billing/src/components/billing-dashboard/contract-lines/FixedContractLinePresetConfiguration.tsx',
      ),
      'utf8',
    );
    const fixedContractLineConfiguration = fs.readFileSync(
      path.join(
        repoRoot,
        'packages/billing/src/components/billing-dashboard/contract-lines/FixedContractLineConfiguration.tsx',
      ),
      'utf8',
    );
    const packageRepository = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/repositories/contractLineRepository.ts'),
      'utf8',
    );
    const serverRepository = fs.readFileSync(
      path.join(repoRoot, 'server/src/lib/repositories/contractLineRepository.ts'),
      'utf8',
    );

    expect(compatibilityHelper).toContain("return input.enableProration ? 'prorated' : DEFAULT_BILLING_CYCLE_ALIGNMENT;");
    expect(contractLineAction).toContain("import { resolveBillingCycleAlignmentForCompatibility } from '@shared/billingClients/billingCycleAlignmentCompatibility';");
    expect(contractLineAction).toContain('fallbackAlignment: existingConfig?.billing_cycle_alignment,');
    expect(contractWizardActions).toContain('billing_cycle_alignment: recurringAuthoringPolicy.billingCycleAlignment,');
    expect(contractLineMappingSnapshot).toContain('resolveBillingCycleAlignmentForCompatibility({');
    expect(contractLineDialog).toContain('resolveBillingCycleAlignmentForCompatibility({');
    expect(fixedPresetConfiguration).toContain('resolveBillingCycleAlignmentForCompatibility({');
    expect(fixedContractLineConfiguration).toContain('resolveBillingCycleAlignmentForCompatibility({');
    expect(packageRepository).toContain('billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({');
    expect(serverRepository).toContain("export * from '@alga-psa/billing/repositories/contractLineRepository'");
    expect(contractLineDialog).not.toContain("billing_cycle_alignment: enableProration ? billingCycleAlignment : 'start'");
    expect(fixedPresetConfiguration).not.toContain("billing_cycle_alignment: enableProration ? billingCycleAlignment : 'start'");
    expect(fixedContractLineConfiguration).not.toContain("billing_cycle_alignment: enableProration ? billingCycleAlignment : 'start'");
  });

  it('T246: repository and model write paths no longer silently drop or normalize recurrence fields inconsistently', () => {
    const contractLineMappingSnapshot = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/lib/billing/contractLineMappingSnapshot.ts'),
      'utf8',
    );
    const contractLineMappingActions = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/actions/contractLineMappingActions.ts'),
      'utf8',
    );
    const contractLineMappingModel = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/models/contractLineMapping.ts'),
      'utf8',
    );
    const packageRepository = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/repositories/contractLineRepository.ts'),
      'utf8',
    );
    const serverRepository = fs.readFileSync(
      path.join(repoRoot, 'server/src/lib/repositories/contractLineRepository.ts'),
      'utf8',
    );

    expect(contractLineMappingSnapshot).toContain('const contractRecurringStorage = normalizeRecurringStorageForLineType(contractLine, contractLine.contract_line_type);');
    expect(contractLineMappingSnapshot).toContain('billing_timing: contractRecurringStorage.billing_timing,');
    expect(contractLineMappingActions).toContain('const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({');
    expect(contractLineMappingActions).toContain('billingTiming: dbUpdateData.billing_timing,');
    expect(contractLineMappingActions).toContain('billing_timing: recurringAuthoringPolicy.billingTiming,');
    expect(contractLineMappingModel).toContain('return normalizeLiveRecurringStorage(line);');
    // `billing_frequency` joined this read because the client-cadence rule needs
    // the STORED frequency as the policy's fallback: that is what tells an
    // untouched legacy mismatch apart from a requested divergent frequency.
    expect(contractLineMappingModel).toContain("first(['cadence_owner', 'billing_timing', 'contract_line_type', 'billing_frequency']);");
    expect(contractLineMappingModel).toContain('billing_timing: recurringAuthoringPolicy.billingTiming,');
    expect(contractLineMappingModel).toContain("'billing_timing',");
    expect(packageRepository).toContain('return normalizeLiveRecurringStorage(row);');
    expect(packageRepository).toContain('fallbackBillingTiming: existingTemplateLine?.billing_timing,');
    expect(packageRepository).toContain('fallbackBillingTiming: existingLine?.billing_timing,');
    expect(serverRepository).toContain("export * from '@alga-psa/billing/repositories/contractLineRepository'");
  });

  it('T064: recurring authoring and storage helpers no longer use template-term fallback reads or shadow writes in normal paths', () => {
    const recurrenceStorageSource = fs.readFileSync(
      path.join(repoRoot, 'shared/billingClients/recurrenceStorageModel.ts'),
      'utf8',
    );
    const contractTemplateSource = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/models/contractTemplate.ts'),
      'utf8',
    );
    const contractLineActionSource = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/actions/contractLineAction.ts'),
      'utf8',
    );
    const packageRepositorySource = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/repositories/contractLineRepository.ts'),
      'utf8',
    );
    const serverRepositorySource = fs.readFileSync(
      path.join(repoRoot, 'server/src/lib/repositories/contractLineRepository.ts'),
      'utf8',
    );

    expect(recurrenceStorageSource).not.toContain('compatibilityFallbacks');
    expect(recurrenceStorageSource).not.toContain('terms_billing_timing');
    expect(contractTemplateSource).not.toContain(".leftJoin('contract_template_line_terms");
    expect(contractLineActionSource).not.toContain('contract_template_line_terms');
    expect(packageRepositorySource).not.toContain('terms_billing_timing');
    expect(packageRepositorySource).not.toContain(".leftJoin('contract_template_line_terms");
    expect(serverRepositorySource).not.toContain('terms_billing_timing');
    expect(serverRepositorySource).not.toContain(".leftJoin('contract_template_line_terms");
    expect(serverRepositorySource).not.toContain("trx('contract_template_line_terms')");
  });

  it('T248: documentation and code treat superseded term-storage tables as historical context, not normal runtime behavior', () => {
    const storageMatrix = fs.readFileSync(
      path.join(
        repoRoot,
        'ee/docs/plans/2026-03-16-service-period-first-billing-and-cadence-ownership/RECURRENCE_STORAGE_MATRIX.md',
      ),
      'utf8',
    );
    const contractLineAction = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/actions/contractLineAction.ts'),
      'utf8',
    );
    const contractTemplateModel = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/models/contractTemplate.ts'),
      'utf8',
    );
    const packageRepository = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/repositories/contractLineRepository.ts'),
      'utf8',
    );
    const serverRepository = fs.readFileSync(
      path.join(repoRoot, 'server/src/lib/repositories/contractLineRepository.ts'),
      'utf8',
    );

    expect(storageMatrix).toContain('legacy read compatibility only');
    expect(contractLineAction).not.toContain('authoritative template storage surface');
    expect(contractTemplateModel).not.toContain('fallback only while older rows coexist');
    expect(packageRepository).not.toContain('staged compatibility fallback only');
    expect(serverRepository).not.toContain('staged compatibility fallback only');
    expect(serverRepository).not.toContain('Legacy template terms remain a read fallback only while historical rows are normalized.');
  });

  it('T249: compatibility readers and writers handle partially migrated recurrence records across authoring and read-model surfaces', () => {
    const clientContractModel = fs.readFileSync(
      path.join(repoRoot, 'packages/clients/src/models/clientContract.ts'),
      'utf8',
    );
    const clientContractLineActions = fs.readFileSync(
      path.join(repoRoot, 'packages/clients/src/actions/clientContractLineActions.ts'),
      'utf8',
    );
    const clientPortalBilling = fs.readFileSync(
      path.join(repoRoot, 'packages/client-portal/src/actions/client-portal-actions/client-billing.ts'),
      'utf8',
    );

    expect(clientContractModel).toContain('normalizeLiveRecurringStorage');
    expect(clientContractModel).toContain('return contractLines.map((line) => normalizeLiveRecurringStorage(line));');
    expect(clientContractLineActions).toContain('const recurringStorage = normalizeLiveRecurringStorage(billing);');
    expect(clientContractLineActions).toContain('const templateRecurringStorage = normalizeRecurringStorageForLineType(templateLine, templateLine.contract_line_type);');
    expect(clientContractLineActions).toContain('billing_timing: templateRecurringStorage.billing_timing,');
    // The copied cadence owner is still the request's explicit value falling back
    // to the NORMALIZED template storage; it now feeds the client-cadence
    // frequency rule, which decides the stored cadence_owner/billing_frequency.
    expect(clientContractLineActions).toContain(
      'sourceCadenceOwner: newBilling.cadence_owner ?? templateRecurringStorage.cadence_owner,',
    );
    expect(clientContractLineActions).toContain('cadence_owner: copiedCadence.cadence_owner,');
    expect(clientContractLineActions).not.toContain("billing_timing: templateLine.billing_timing ?? 'arrears'");
    expect(clientContractLineActions).not.toContain(
      "cadence_owner: newBilling.cadence_owner ?? templateLine.cadence_owner ?? 'client'",
    );
    expect(clientPortalBilling).toContain('normalizeLiveRecurringStorage');
    expect(clientPortalBilling).toContain('return plan ? normalizeLiveRecurringStorage(plan as any) as IClientContractLine : null;');
  });

  it('T242: template-line cadence_owner schema and backfill behavior stay correct for v1 template recurrence storage', async () => {
    const migrationPath = path.join(
      repoRoot,
      'server/migrations/20260317213000_add_cadence_owner_to_contract_template_lines.cjs',
    );
    const migrationSource = fs.readFileSync(migrationPath, 'utf8');
    const migrationModule = await import(pathToFileURL(migrationPath).href);
    const { knex, state } = createTemplateMigrationKnex([
      { cadence_owner: null },
      { cadence_owner: 'client' },
      { cadence_owner: 'contract' },
    ]);

    await migrationModule.up(knex);

    expect(migrationSource).toContain("table.string('cadence_owner', 16).notNullable().defaultTo('client')");
    expect(migrationSource).toContain("CHECK (cadence_owner IN ('client', 'contract'))");
    expect(state.addedCadenceOwnerColumn).toBe(true);
    expect(state.rows.map((row) => row.cadence_owner)).toEqual(['client', 'client', 'contract']);
    expect(state.rawCalls.some((sql) => sql.includes('contract_template_lines_cadence_owner_check'))).toBe(true);
  });

  it('T243: preset-backed cadence_owner defaults survive migration backfill and remain create-time propagation defaults', async () => {
    const migrationPath = path.join(
      repoRoot,
      'server/migrations/20260317193000_add_cadence_owner_to_contract_line_presets.cjs',
    );
    const migrationSource = fs.readFileSync(migrationPath, 'utf8');
    const migrationModule = await import(pathToFileURL(migrationPath).href);
    const { knex, state } = createPresetMigrationKnex([
      { cadence_owner: null },
      { cadence_owner: 'client' },
      { cadence_owner: 'contract' },
    ]);

    await migrationModule.up(knex);

    expect(migrationSource).toContain("table.string('cadence_owner', 20).nullable()");
    expect(migrationSource).toContain("CHECK (cadence_owner IN ('client', 'contract'))");
    expect(state.addedCadenceOwnerColumn).toBe(true);
    expect(state.alteredToNotNull).toBe(true);
    expect(state.rows.map((row) => row.cadence_owner)).toEqual(['client', 'client', 'contract']);
    expect(state.rawCalls.some((sql) => sql.includes('contract_line_presets_cadence_owner_check'))).toBe(true);
  });
});
