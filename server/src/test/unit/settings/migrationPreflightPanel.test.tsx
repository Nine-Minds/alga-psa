// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deniedPermissions, migrationPanelActions } from './migrationPanelFixtures';
import * as migrationUi from '../../../components/settings/migrations/migrationUi';
import { EXCLUSION_REPORT_PREFIX } from '../../../lib/migrations/types';
import type {
  MigrationJobDetails,
  MigrationPreflightRecord,
  MigrationPreflightRecordsResult,
  PreflightResult,
} from '../../../lib/migrations/types';

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createInstance } = await import('i18next');
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: {
      en: {
        'msp/settings': JSON.parse(
          readFileSync(`${process.cwd()}/public/locales/en/msp/settings.json`, 'utf8')
        ),
      },
    },
    interpolation: { escapeValue: false },
  });
  return {
    useTranslation: (namespace: string) => ({
      t: i18n.getFixedT('en', namespace),
      i18n: { language: 'en' },
    }),
  };
});

const actions = vi.hoisted(() => ({
  getReport: vi.fn(),
  getRecords: vi.fn(),
  resolveConflict: vi.fn(),
  setImporterWins: vi.fn(),
  runPreflight: vi.fn(),
  execute: vi.fn(),
  csv: vi.fn(),
}));

vi.mock('@/lib/migrations/migrationActions', () => ({
  getMigrationPreflightReport: actions.getReport,
  getMigrationPreflightRecords: actions.getRecords,
  resolveMigrationConflict: actions.resolveConflict,
  setMigrationRecordImporterWinsFields: actions.setImporterWins,
  preflightMigrationJob: actions.runPreflight,
  executeMigrationJob: actions.execute,
  getMigrationReportCsv: actions.csv,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange, placeholder, disabled }: any) => (
    <select
      id={id}
      value={value ?? ''}
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="">{placeholder}</option>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant, size, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <span data-testid="spinner" /> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children, variant }: any) => <span data-variant={variant}>{children}</span>,
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div role="alert">{children}</div>,
  AlertDescription: ({ children }: any) => <span>{children}</span>,
}));

import MigrationPreflightPanel from '../../../components/settings/migrations/MigrationPreflightPanel';

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const CONFLICT_1_ID = '22222222-2222-4222-8222-222222222221';
const CONFLICT_2_ID = '22222222-2222-4222-8222-222222222222';
const CONFLICT_3_ID = '22222222-2222-4222-8222-222222222223';
const MATCHED_ID = '33333333-3333-4333-8333-333333333331';
const NEW_ID = '44444444-4444-4444-8444-444444444441';
const SKIPPED_ID = '55555555-5555-4555-8555-555555555551';
const TARGET_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const TARGET_B_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const TARGET_MATCHED_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const TARGET_SKIPPED_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

const RAW_UUIDS = [
  CONFLICT_1_ID,
  CONFLICT_2_ID,
  CONFLICT_3_ID,
  MATCHED_ID,
  NEW_ID,
  SKIPPED_ID,
  TARGET_A_ID,
  TARGET_B_ID,
  TARGET_MATCHED_ID,
  TARGET_SKIPPED_ID,
];

function makeDetails(state: MigrationJobDetails['state']): MigrationJobDetails {
  return {
    migrationJobId: JOB_ID,
    state,
    failureCode: null,
    sourceOrigin: 'upload',
    sourceConnectionId: null,
    pullOptions: null,
    pullProgress: null,
    sourceFiles: [],
    sourceFileName: 'snipeit.amp',
    packageId: 'pkg-1',
    sourceSystem: 'snipeit',
    producer: 'snipeit@1.0',
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-10T10:00:00Z',
    completedAt: null,
    ownerUserId: '99999999-9999-4999-8999-999999999999',
    entityCounts: {},
    conversionNotes: [],
    conversionNoteCount: 0,
    failureDiagnostics: [],
    manifest: null,
    configuration: {},
    error: null,
    preflightedAt: '2026-12-10T10:05:00Z',
    startedAt: null,
  };
}

function makeFixtureRecords(): Record<'conflict' | 'matched' | 'new' | 'skipped', MigrationPreflightRecord[]> {
  return {
    conflict: [
      {
        migrationStagedRecordId: CONFLICT_1_ID,
        entityType: 'assets',
        packageRecordId: 'asset-c1',
        sourceRecordId: 'snipe-c1',
        recordLabel: 'Laptop Conflict Alpha',
        recordSubtitle: 'SNIPE-C1 · SN-DUP-1',
        plannedOutcome: 'conflict',
        plannedMatchKey: 'serial',
        plannedTargetEntityType: null,
        plannedTargetEntityId: null,
        targetDisplayName: null,
        targetSubtitle: null,
        conflictCandidates: [
          {
            entityType: 'asset',
            entityId: TARGET_A_ID,
            displayName: 'RMM Laptop One',
            subtitle: 'Tag: AST-001 · S/N: SN-DUP-1 · Acme Corp · RMM: ninjarmm',
            selectable: true,
          },
          {
            entityType: 'asset',
            entityId: TARGET_B_ID,
            displayName: 'RMM Laptop Two',
            subtitle: 'Tag: AST-002 · S/N: SN-DUP-1 · Acme Corp',
            selectable: true,
          },
        ],
        conflictResolution: null,
        fieldDifferences: [],
        importerWinsFields: [],
        validationState: 'blocked',
        validationErrors: [],
      },
      {
        migrationStagedRecordId: CONFLICT_2_ID,
        entityType: 'assets',
        packageRecordId: 'asset-c2',
        sourceRecordId: 'snipe-c2',
        recordLabel: 'Laptop Conflict Beta',
        recordSubtitle: 'SNIPE-C2 · SN-DUP-2',
        plannedOutcome: 'conflict',
        plannedMatchKey: 'asset_tag',
        plannedTargetEntityType: null,
        plannedTargetEntityId: null,
        targetDisplayName: null,
        targetSubtitle: null,
        conflictCandidates: [
          {
            entityType: 'staged_asset',
            entityId: CONFLICT_3_ID,
            displayName: 'Laptop Conflict Gamma',
            subtitle: 'SNIPE-C2 · SN-DUP-3',
            selectable: false,
          },
        ],
        conflictResolution: null,
        fieldDifferences: [],
        importerWinsFields: [],
        validationState: 'blocked',
        validationErrors: [],
      },
      {
        migrationStagedRecordId: CONFLICT_3_ID,
        entityType: 'assets',
        packageRecordId: 'asset-c3',
        sourceRecordId: 'snipe-c3',
        recordLabel: 'Laptop Conflict Gamma',
        recordSubtitle: 'SNIPE-C2 · SN-DUP-3',
        plannedOutcome: 'conflict',
        plannedMatchKey: 'asset_tag',
        plannedTargetEntityType: null,
        plannedTargetEntityId: null,
        targetDisplayName: null,
        targetSubtitle: null,
        conflictCandidates: [
          {
            entityType: 'staged_asset',
            entityId: CONFLICT_2_ID,
            displayName: 'Laptop Conflict Beta',
            subtitle: 'SNIPE-C2 · SN-DUP-2',
            selectable: false,
          },
        ],
        conflictResolution: null,
        fieldDifferences: [],
        importerWinsFields: [],
        validationState: 'blocked',
        validationErrors: [],
      },
    ],
    matched: [
      {
        migrationStagedRecordId: MATCHED_ID,
        entityType: 'assets',
        packageRecordId: 'asset-m1',
        sourceRecordId: 'snipe-m1',
        recordLabel: 'Snipe-IT Latitude',
        recordSubtitle: 'SNIPE-0042 · SN-RMM-100',
        plannedOutcome: 'matched',
        plannedMatchKey: 'serial',
        plannedTargetEntityType: 'asset',
        plannedTargetEntityId: TARGET_MATCHED_ID,
        targetDisplayName: 'RMM-LAPTOP-01',
        targetSubtitle: 'Tag: OLD-001 · S/N: SN-RMM-100 · Acme Corp · RMM: ninjarmm',
        conflictCandidates: [],
        conflictResolution: null,
        fieldDifferences: [
          {
            field: 'name',
            existingValue: 'RMM-LAPTOP-01',
            incomingValue: 'Snipe-IT Latitude',
            existingDisplayValue: 'RMM-LAPTOP-01',
            incomingDisplayValue: 'Snipe-IT Latitude',
            ownership: 'rmm_owned',
            resolution: 'keep_existing',
          },
          {
            field: 'asset_tag',
            existingValue: 'OLD-001',
            incomingValue: 'SNIPE-0042',
            existingDisplayValue: 'OLD-001',
            incomingDisplayValue: 'SNIPE-0042',
            ownership: 'importer_owned',
            resolution: 'apply_incoming',
          },
        ],
        importerWinsFields: [],
        validationState: 'valid',
        validationErrors: [],
      },
    ],
    new: [
      {
        migrationStagedRecordId: NEW_ID,
        entityType: 'assets',
        packageRecordId: 'asset-n1',
        sourceRecordId: 'snipe-n1',
        recordLabel: 'Brand New Dock',
        recordSubtitle: 'SNIPE-NEW-1',
        plannedOutcome: 'new',
        plannedMatchKey: null,
        plannedTargetEntityType: null,
        plannedTargetEntityId: null,
        targetDisplayName: null,
        targetSubtitle: null,
        conflictCandidates: [],
        conflictResolution: null,
        fieldDifferences: [],
        importerWinsFields: [],
        validationState: 'valid',
        validationErrors: [],
      },
    ],
    skipped: [
      {
        migrationStagedRecordId: SKIPPED_ID,
        entityType: 'assets',
        packageRecordId: 'asset-s1',
        sourceRecordId: 'snipe-s1',
        recordLabel: 'Previously Imported Monitor',
        recordSubtitle: 'SNIPE-SKIP-1',
        plannedOutcome: 'skipped',
        plannedMatchKey: 'identity_mapping',
        plannedTargetEntityType: 'asset',
        plannedTargetEntityId: TARGET_SKIPPED_ID,
        targetDisplayName: 'Existing Monitor 27',
        targetSubtitle: 'Acme Corp',
        conflictCandidates: [],
        conflictResolution: null,
        fieldDifferences: [],
        importerWinsFields: [],
        validationState: 'valid',
        validationErrors: [],
      },
    ],
  };
}

describe('MigrationPreflightPanel external import reports', () => {
  const prices = 'CATALOG_PRICES_DEFERRED';
  const exclusions = 'ATTACHMENT_FILES_EXCLUDED';

  afterEach(() => {
    deniedPermissions.clear();
    cleanup();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function renderReports(codes: string[], summaries: Record<string, unknown> = {}) {
    const report: PreflightResult = {
      state: 'ready', plan: [], preflightedAt: '2026-12-10T10:05:00Z',
      issues: codes.map(code => ({ severity: 'warning', code, message: code })),
    };
    const { getMigrationPreflightReport, getMigrationReportCsv } = await migrationPanelActions(JOB_ID, {
      migration_reports: Object.entries({ preflight: report, ...summaries }).map(([report_type, summary]) => ({
        migration_job_id: JOB_ID, report_type, summary,
      })),
      migration_staged_records: [{
        migration_job_id: JOB_ID, entity_type: 'catalog_prices', planned_outcome: 'skipped', planned_match_key: null,
        payload: { item_kind: 'product', sku: 'RTR', name: 'Router', rate_minor: 1250, currency: 'EUR' },
      }],
    });
    actions.getReport.mockImplementation(getMigrationPreflightReport);
    actions.csv.mockImplementation(getMigrationReportCsv);
    const download = vi.spyOn(migrationUi, 'downloadTextFile').mockImplementation(() => {});
    const details = {
      ...makeDetails('ready'), sourceSystem: 'connectwise-psa', sourceFileName: 'connectwise.amp', producer: 'connectwise-psa',
    };
    render(<MigrationPreflightPanel details={details} onStateChanged={vi.fn()} />);
    await screen.findByRole('button', { name: 'Download CSV' });
    return download;
  }

  it('downloads the deferred catalog price with a decimal price and currency', async () => {
    const download = await renderReports([prices]);
    fireEvent.click(document.getElementById('amp-download-prices')!);
    await waitFor(() => expect(download).toHaveBeenCalledWith(
      `prices-${JOB_ID}.csv`, 'item_kind,sku,name,price,currency\nproduct,RTR,Router,12.50,EUR', 'text/csv'
    ));
  });

  it('requires billing access for deferred prices but not for exclusions', async () => {
    deniedPermissions.add('billing:read');
    const download = await renderReports([prices, exclusions], { inspection: { exclusions: [] } });
    fireEvent.click(document.getElementById('amp-download-prices')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('You need permission to view billing to download prices.');
    expect(download).not.toHaveBeenCalled();
    fireEvent.click(document.getElementById('amp-download-exclusions')!);
    await waitFor(() => expect(download).toHaveBeenCalledWith(`exclusions-${JOB_ID}.csv`, expect.any(String), 'text/csv'));
  });

  it.each(['paged', 'legacy inline'])('downloads %s attachment exclusions with one header', async storage => {
    const attachment = {
      package_record_id: 'attachment-1', entity_package_record_id: 'ticket-42',
      reason: 'attachment_unreadable', detail: 'Ticket 42 — report.pdf (512 bytes)',
    };
    const download = await renderReports([exclusions], storage === 'paged' ? {
      inspection: { exclusionPages: 2, attachmentExclusionCount: 2, exclusions: [] },
      [`${EXCLUSION_REPORT_PREFIX}0`]: { exclusions: [attachment] },
      [`${EXCLUSION_REPORT_PREFIX}1`]: { exclusions: [
        { ...attachment, package_record_id: 'attachment-2', detail: 'Ticket 42 — notes.txt (12 bytes)' },
      ] },
    } : {
      inspection: { exclusions: [attachment] },
    });
    fireEvent.click(document.getElementById('amp-download-exclusions')!);
    const lines = [
      'package_record_id,entity_package_record_id,reason,detail',
      'attachment-1,ticket-42,attachment_unreadable,Ticket 42 — report.pdf (512 bytes)',
    ];
    if (storage === 'paged') lines.push('attachment-2,ticket-42,attachment_unreadable,Ticket 42 — notes.txt (12 bytes)');
    await waitFor(() => expect(download).toHaveBeenCalledWith(
      `exclusions-${JOB_ID}.csv`, lines.join('\n'), 'text/csv'
    ));
  });

  it.each([
    { codes: [], showPrices: false, showExclusions: false },
    { codes: [prices], showPrices: true, showExclusions: false },
    { codes: [exclusions], showPrices: false, showExclusions: true },
    { codes: [prices, exclusions], showPrices: true, showExclusions: true },
  ])('shows only the downloads for warnings $codes', async ({ codes, showPrices, showExclusions }) => {
    await renderReports(codes);
    expect(Boolean(document.getElementById('amp-download-prices'))).toBe(showPrices);
    expect(Boolean(document.getElementById('amp-download-exclusions'))).toBe(showExclusions);
  });

  it.each([
    ['prices', 'downloadPrices', 'Failed to download the price book CSV.'],
    ['exclusions', 'downloadExclusions', 'Failed to download the excluded files CSV.'],
  ])('displays the %s error when the download fails', async (kind, key, message) => {
    const download = await renderReports([prices, exclusions], {
      inspection: { exclusionPages: 1, attachmentExclusionCount: 1 },
    });
    const displayError = vi.spyOn(migrationUi, 'migrationDisplayErrorMessage');
    // Let the real exclusions action encounter the missing report page.
    if (kind === 'prices') actions.csv.mockRejectedValueOnce(new SyntaxError('Unexpected token in price data'));
    fireEvent.click(document.getElementById(`amp-download-${kind}`)!);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(displayError).toHaveBeenCalledWith(
      expect.objectContaining({ key: `importExport.migration.preflight.errors.${key}` }), expect.any(Function)
    );
    expect(download).not.toHaveBeenCalled();
  });
});

describe('MigrationPreflightPanel dry-run preview & conflict resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders outcome-grouped tabs, display names with no raw UUIDs, and per-field importer-wins toggles', async () => {
    const groups = makeFixtureRecords();
    const report: PreflightResult = {
      state: 'blocked',
      issues: [
        {
          severity: 'blocking',
          code: 'RECONCILIATION_CONFLICT',
          message: '3 assets have reconciliation conflicts',
          entityType: 'assets',
          recordCount: 3,
        },
      ],
      plan: [
        {
          entityType: 'assets',
          stagedCount: 6,
          toCreate: 1,
          matched: 1,
          toSkipIdentityMapped: 1,
          conflicts: 3,
          blocked: 3,
        },
      ],
      preflightedAt: '2026-12-10T10:05:00Z',
    };

    actions.getReport.mockResolvedValue(report);
    actions.getRecords.mockImplementation(
      async (_jobId: string, opts: { outcome?: keyof typeof groups }): Promise<MigrationPreflightRecordsResult> => {
        const outcome = opts.outcome ?? 'conflict';
        const counts = {
          conflict: groups.conflict.length,
          matched: groups.matched.length,
          new: groups.new.length,
          skipped: groups.skipped.length,
        };
        return {
          records: groups[outcome],
          totalCount: groups[outcome].length,
          outcomeCounts: counts,
          jobOutcomeCounts: counts,
          entityTypes: ['assets'],
          hasMore: false,
        };
      }
    );

    actions.setImporterWins.mockResolvedValue({
      migrationStagedRecordId: MATCHED_ID,
      importerWinsFields: ['name'],
      fieldDifferences: [
        {
          field: 'name',
          existingValue: 'RMM-LAPTOP-01',
          incomingValue: 'Snipe-IT Latitude',
          existingDisplayValue: 'RMM-LAPTOP-01',
          incomingDisplayValue: 'Snipe-IT Latitude',
          ownership: 'rmm_owned',
          resolution: 'apply_incoming',
        },
        {
          field: 'asset_tag',
          existingValue: 'OLD-001',
          incomingValue: 'SNIPE-0042',
          existingDisplayValue: 'OLD-001',
          incomingDisplayValue: 'SNIPE-0042',
          ownership: 'importer_owned',
          resolution: 'apply_incoming',
        },
      ],
    });

    const { container } = render(
      <MigrationPreflightPanel details={makeDetails('blocked')} onStateChanged={vi.fn()} />
    );

    // Default tab is Conflicts when conflicts > 0.
    expect(await screen.findByText('Laptop Conflict Alpha')).toBeTruthy();
    expect(screen.getAllByText('RMM Laptop One').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('RMM Laptop Two').length).toBeGreaterThanOrEqual(1);

    // Non-selectable staged_asset candidate shows badge and does not render a target picker.
    expect(document.getElementById(`amp-conflict-target-select-${CONFLICT_1_ID}`)).not.toBeNull();
    expect(document.getElementById(`amp-conflict-target-select-${CONFLICT_2_ID}`)).toBeNull();

    // Verify tab counts.
    expect(document.getElementById('amp-preflight-tab-conflict')).toHaveTextContent('Conflicts3');
    expect(document.getElementById('amp-preflight-tab-matched')).toHaveTextContent('Matched1');
    expect(document.getElementById('amp-preflight-tab-new')).toHaveTextContent('New1');
    expect(document.getElementById('amp-preflight-tab-skipped')).toHaveTextContent('Skipped1');

    // Run migration button is disabled while conflicts remain and shows remaining count.
    expect(document.getElementById('amp-run-migration-button')).toBeDisabled();
    expect(screen.getByTestId('amp-preflight-conflicts-blocking-message')).toHaveTextContent(
      '3 unresolved conflicts'
    );

    // No raw UUIDs appear in rendered visible text.
    const visibleText = container.textContent ?? '';
    for (const uuid of RAW_UUIDS) {
      expect(visibleText).not.toContain(uuid);
    }

    // Switch to Matched tab and inspect field differences + importer-wins toggle.
    fireEvent.click(document.getElementById('amp-preflight-tab-matched')!);
    expect((await screen.findAllByText('Snipe-IT Latitude')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('RMM-LAPTOP-01').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('RMM-owned')).toBeTruthy();
    expect(screen.getByText('Keep existing')).toBeTruthy();

    // Toggle importer-wins on RMM-owned `name` field.
    const checkbox = document.getElementById(`amp-importer-wins-${MATCHED_ID}-name`) as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(false);
    // Importer-owned `asset_tag` does not get an override checkbox.
    expect(document.getElementById(`amp-importer-wins-${MATCHED_ID}-asset_tag`)).toBeNull();

    fireEvent.click(checkbox);

    await waitFor(() => {
      expect(actions.setImporterWins).toHaveBeenCalledWith(JOB_ID, MATCHED_ID, ['name']);
    });
    expect(checkbox.checked).toBe(true);
    expect(screen.queryByText('Keep existing')).toBeNull();

    // Switch to New & Skipped tabs and verify display names.
    fireEvent.click(document.getElementById('amp-preflight-tab-new')!);
    expect(await screen.findByText('Brand New Dock')).toBeTruthy();

    fireEvent.click(document.getElementById('amp-preflight-tab-skipped')!);
    expect(await screen.findByText('Previously Imported Monitor')).toBeTruthy();
    expect(screen.getByText('Existing Monitor 27')).toBeTruthy();
    expect(screen.getByText('Already migrated')).toBeTruthy();
  });

  it('says that the run waits for a full import', async () => {
    actions.getReport.mockResolvedValue({ state: 'ready', issues: [], plan: [], preflightedAt: '2026-12-10T10:05:00Z' });
    actions.getRecords.mockResolvedValue({ records: [], counts: { conflict: 0, matched: 0, new: 0, skipped: 0 }, total: 0 });
    actions.execute.mockResolvedValue({ error: 'TENANT_IMPORT_ACTIVE' });
    const onStateChanged = vi.fn();
    render(<MigrationPreflightPanel details={makeDetails('ready')} onStateChanged={onStateChanged} />);
    await waitFor(() => expect(document.getElementById('amp-run-migration-button')).toBeEnabled());
    fireEvent.click(document.getElementById('amp-run-migration-button')!);
    expect(await screen.findByText(/^A full import into this workspace is not finished\./)).toBeTruthy();
    expect(onStateChanged).not.toHaveBeenCalled();
  });

  it('resolves conflicts via choose target, create new, and skip, enabling Run migration only when zero conflicts remain', async () => {
    const groups = makeFixtureRecords();
    let currentState: MigrationJobDetails['state'] = 'blocked';

    const buildReport = (): PreflightResult => {
      const remaining = groups.conflict.length;
      return {
        state: remaining > 0 ? 'blocked' : 'ready',
        issues:
          remaining > 0
            ? [
                {
                  severity: 'blocking',
                  code: 'RECONCILIATION_CONFLICT',
                  message: `${remaining} unresolved`,
                  entityType: 'assets',
                  recordCount: remaining,
                },
              ]
            : [],
        plan: [
          {
            entityType: 'assets',
            stagedCount: 6,
            toCreate: groups.new.length,
            matched: groups.matched.length,
            toSkipIdentityMapped: groups.skipped.length,
            conflicts: remaining,
            blocked: remaining,
          },
        ],
        preflightedAt: '2026-12-10T10:05:00Z',
      };
    };

    actions.getReport.mockImplementation(async () => buildReport());
    actions.getRecords.mockImplementation(
      async (_jobId: string, opts: { outcome?: keyof typeof groups }): Promise<MigrationPreflightRecordsResult> => {
        const outcome = opts.outcome ?? 'conflict';
        const counts = {
          conflict: groups.conflict.length,
          matched: groups.matched.length,
          new: groups.new.length,
          skipped: groups.skipped.length,
        };
        return {
          records: [...groups[outcome]],
          totalCount: groups[outcome].length,
          outcomeCounts: counts,
          jobOutcomeCounts: counts,
          entityTypes: ['assets'],
          hasMore: false,
        };
      }
    );

    actions.resolveConflict.mockImplementation(async (_jobId, recordId, resolution) => {
      const idx = groups.conflict.findIndex((r) => r.migrationStagedRecordId === recordId);
      if (idx >= 0) {
        const [moved] = groups.conflict.splice(idx, 1);
        if (resolution?.action === 'match') {
          groups.matched.push({
            ...moved,
            plannedOutcome: 'matched',
            plannedTargetEntityType: resolution.targetEntityType,
            plannedTargetEntityId: resolution.targetEntityId,
            targetDisplayName: 'RMM Laptop One',
            conflictCandidates: [],
            conflictResolution: resolution,
          });
        } else if (resolution?.action === 'create_new') {
          groups.new.push({
            ...moved,
            plannedOutcome: 'new',
            conflictCandidates: [],
            conflictResolution: resolution,
          });
        } else if (resolution?.action === 'skip') {
          groups.skipped.push({
            ...moved,
            plannedOutcome: 'skipped',
            conflictCandidates: [],
            conflictResolution: resolution,
          });
        }
      }
      currentState = groups.conflict.length > 0 ? 'blocked' : 'ready';
      return buildReport();
    });

    const Harness = () => {
      const [details, setDetails] = React.useState<MigrationJobDetails>(makeDetails('blocked'));
      return (
        <MigrationPreflightPanel
          details={details}
          onStateChanged={() => {
            setDetails(makeDetails(currentState));
          }}
        />
      );
    };

    render(<Harness />);

    expect(await screen.findByText('Laptop Conflict Alpha')).toBeTruthy();
    expect(document.getElementById('amp-run-migration-button')).toBeDisabled();

    // 1. Resolve conflict 1 via Choose target -> Use target
    const matchBtn = document.getElementById(`amp-conflict-match-button-${CONFLICT_1_ID}`)!;
    expect(matchBtn).toBeDisabled();
    fireEvent.change(document.getElementById(`amp-conflict-target-select-${CONFLICT_1_ID}`)!, {
      target: { value: `asset:${TARGET_A_ID}` },
    });
    expect(matchBtn).not.toBeDisabled();
    fireEvent.click(matchBtn);

    await waitFor(() => {
      expect(actions.resolveConflict).toHaveBeenCalledWith(JOB_ID, CONFLICT_1_ID, {
        action: 'match',
        targetEntityType: 'asset',
        targetEntityId: TARGET_A_ID,
      });
    });
    await waitFor(() => {
      expect(screen.queryByText('Laptop Conflict Alpha')).toBeNull();
    });
    // Still 2 conflicts left -> Run migration stays disabled.
    expect(document.getElementById('amp-run-migration-button')).toBeDisabled();
    expect(screen.getByTestId('amp-preflight-conflicts-blocking-message')).toHaveTextContent(
      '2 unresolved conflicts'
    );

    // 2. Resolve conflict 2 via Create new
    fireEvent.click(document.getElementById(`amp-conflict-create-new-button-${CONFLICT_2_ID}`)!);
    await waitFor(() => {
      expect(actions.resolveConflict).toHaveBeenCalledWith(JOB_ID, CONFLICT_2_ID, {
        action: 'create_new',
      });
    });
    await waitFor(() => {
      expect(document.getElementById(`amp-conflict-create-new-button-${CONFLICT_2_ID}`)).toBeNull();
    });
    // Still 1 conflict left -> Run migration stays disabled.
    expect(document.getElementById('amp-run-migration-button')).toBeDisabled();
    expect(screen.getByTestId('amp-preflight-conflicts-blocking-message')).toHaveTextContent(
      '1 unresolved conflict'
    );

    // 3. Resolve conflict 3 via Skip -> zero conflicts left -> Run migration enables!
    fireEvent.click(document.getElementById(`amp-conflict-skip-button-${CONFLICT_3_ID}`)!);
    await waitFor(() => {
      expect(actions.resolveConflict).toHaveBeenCalledWith(JOB_ID, CONFLICT_3_ID, {
        action: 'skip',
      });
    });

    await waitFor(() => {
      expect(document.getElementById('amp-run-migration-button')).toBeEnabled();
    });
    expect(screen.queryByTestId('amp-preflight-conflicts-blocking-message')).toBeNull();
    expect(await screen.findByText('No unresolved conflicts.')).toBeTruthy();

    // Verify tabs reflect the resolved records.
    expect(within(document.getElementById('amp-preflight-tab-conflict')!).getByText('0')).toBeTruthy();
    expect(within(document.getElementById('amp-preflight-tab-matched')!).getByText('2')).toBeTruthy();
    expect(within(document.getElementById('amp-preflight-tab-new')!).getByText('2')).toBeTruthy();
    expect(within(document.getElementById('amp-preflight-tab-skipped')!).getByText('2')).toBeTruthy();
  });
});
