'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import {
  getMigrationPreflightRecords,
  resolveMigrationConflict,
  setMigrationRecordImporterWinsFields,
} from '@/lib/migrations/migrationActions';
import type {
  MigrationConflictResolution,
  MigrationOutcomeCountTotals,
  MigrationPlannedOutcome,
  MigrationPreflightFieldDifference,
  MigrationPreflightRecord,
  PreflightResult,
} from '@/lib/migrations/types';
import {
  formatMigrationTimestamp,
  migrationDiffFieldLabel,
  migrationDisplayErrorMessage,
  migrationEntityLabel,
  migrationFieldOwnershipLabel,
  migrationFieldResolutionLabel,
  migrationMatchKeyLabel,
  migrationOutcomeLabel,
  type MigrationDisplayError,
} from './migrationUi';

const OUTCOME_TAB_ORDER: readonly MigrationPlannedOutcome[] = [
  'conflict',
  'matched',
  'new',
  'skipped',
];
const PAGE_SIZE = 50;

const EMPTY_TOTALS: MigrationOutcomeCountTotals = {
  matched: 0,
  new: 0,
  skipped: 0,
  conflict: 0,
};

interface MigrationPreflightRecordsSectionProps {
  migrationJobId: string;
  canEdit: boolean;
  /** Initial conflict count from the preflight plan summary so the default tab picks conflict immediately. */
  initialConflictCount: number;
  /** Changes whenever preflight re-runs so the record list stays fresh. */
  refreshToken: string;
  onConflictResolved: (nextReport: PreflightResult) => Promise<void> | void;
  onJobConflictCountChange: (count: number) => void;
  onActionBusyChange: (busy: boolean) => void;
}

function defaultOutcomeForCounts(counts: MigrationOutcomeCountTotals): MigrationPlannedOutcome {
  if (counts.conflict > 0) return 'conflict';
  if (counts.matched > 0) return 'matched';
  if (counts.new > 0) return 'new';
  if (counts.skipped > 0) return 'skipped';
  return 'conflict';
}

function isFieldOverridable(diff: MigrationPreflightFieldDifference): boolean {
  return (
    diff.existingValue !== null &&
    diff.existingValue !== undefined &&
    diff.ownership !== 'importer_owned'
  );
}

const MigrationPreflightRecordsSection = ({
  migrationJobId,
  canEdit,
  initialConflictCount,
  refreshToken,
  onConflictResolved,
  onJobConflictCountChange,
  onActionBusyChange,
}: MigrationPreflightRecordsSectionProps): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const [activeOutcome, setActiveOutcome] = useState<MigrationPlannedOutcome>(
    initialConflictCount > 0 ? 'conflict' : 'matched'
  );
  const [selectedEntityType, setSelectedEntityType] = useState<string>('');
  const [records, setRecords] = useState<MigrationPreflightRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [outcomeCounts, setOutcomeCounts] = useState<MigrationOutcomeCountTotals>(EMPTY_TOTALS);
  const [entityTypes, setEntityTypes] = useState<AmpEntityType[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<MigrationDisplayError | null>(null);
  const [mutationError, setMutationError] = useState<MigrationDisplayError | null>(null);
  const [busyRecordIds, setBusyRecordIds] = useState<Record<string, boolean>>({});
  const [selectedTargets, setSelectedTargets] = useState<Record<string, string>>({});
  const [expandedDiffIds, setExpandedDiffIds] = useState<Record<string, boolean>>({});

  const hasUserSelectedTabRef = useRef(false);
  const requestSeqRef = useRef(0);

  // Reset user tab override when switching jobs.
  useEffect(() => {
    hasUserSelectedTabRef.current = false;
    setSelectedEntityType('');
    setSelectedTargets({});
    setExpandedDiffIds({});
  }, [migrationJobId]);

  const anyRecordBusy = useMemo(
    () => Object.values(busyRecordIds).some(Boolean),
    [busyRecordIds]
  );

  useEffect(() => {
    onActionBusyChange(anyRecordBusy);
  }, [anyRecordBusy, onActionBusyChange]);

  const fetchRecords = useCallback(
    async (
      outcome: MigrationPlannedOutcome,
      entityType: string,
      offset: number,
      append: boolean
    ) => {
      const seq = ++requestSeqRef.current;
      if (append) {
        setIsLoadingMore(true);
      } else {
        setIsLoading(true);
      }
      setLoadError(null);

      try {
        const result = await getMigrationPreflightRecords(migrationJobId, {
          outcome,
          entityType: entityType ? (entityType as AmpEntityType) : undefined,
          limit: PAGE_SIZE,
          offset,
        });

        if (seq !== requestSeqRef.current) return;

        onJobConflictCountChange(result.jobOutcomeCounts.conflict);
        setOutcomeCounts(result.outcomeCounts);
        setEntityTypes(result.entityTypes);

        // On initial load for a job, pick the first non-empty outcome tab
        // (always preferring `conflict` whenever conflicts exist).
        if (!append && !hasUserSelectedTabRef.current) {
          const preferred = defaultOutcomeForCounts(result.outcomeCounts);
          hasUserSelectedTabRef.current = true;
          if (preferred !== outcome) {
            setActiveOutcome(preferred);
            return;
          }
        }

        setRecords((prev) => (append ? [...prev, ...result.records] : result.records));
        setTotalCount(result.totalCount);
        setHasMore(result.hasMore);

        if (!append && outcome === 'matched' && result.records.length <= 10) {
          const initialExpanded: Record<string, boolean> = {};
          for (const rec of result.records) {
            if (rec.fieldDifferences.length > 0) {
              initialExpanded[rec.migrationStagedRecordId] = true;
            }
          }
          setExpandedDiffIds(initialExpanded);
        }
      } catch (error) {
        if (seq !== requestSeqRef.current) return;
        setLoadError({
          error,
          key: 'importExport.migration.preflight.errors.loadRecords',
          defaultValue: 'Failed to load staged reconciliation records.',
        });
      } finally {
        if (seq === requestSeqRef.current) {
          setIsLoading(false);
          setIsLoadingMore(false);
        }
      }
    },
    [migrationJobId, onJobConflictCountChange]
  );

  useEffect(() => {
    void fetchRecords(activeOutcome, selectedEntityType, 0, false);
  }, [fetchRecords, activeOutcome, selectedEntityType, refreshToken]);

  const handleTabChange = useCallback((nextTab: string) => {
    hasUserSelectedTabRef.current = true;
    setActiveOutcome(nextTab as MigrationPlannedOutcome);
  }, []);

  const handleEntityFilterChange = useCallback((nextValue: string) => {
    setSelectedEntityType(nextValue);
  }, []);

  const handleLoadMore = useCallback(() => {
    void fetchRecords(activeOutcome, selectedEntityType, records.length, true);
  }, [fetchRecords, activeOutcome, selectedEntityType, records.length]);

  const handleResolveConflict = useCallback(
    async (stagedRecordId: string, resolution: MigrationConflictResolution | null) => {
      setBusyRecordIds((prev) => ({ ...prev, [stagedRecordId]: true }));
      setMutationError(null);
      try {
        const nextReport = await resolveMigrationConflict(
          migrationJobId,
          stagedRecordId,
          resolution
        );
        setSelectedTargets((prev) => {
          const copy = { ...prev };
          delete copy[stagedRecordId];
          return copy;
        });
        await onConflictResolved(nextReport);
        await fetchRecords(activeOutcome, selectedEntityType, 0, false);
      } catch (error) {
        setMutationError({
          error,
          key: 'importExport.migration.preflight.errors.resolveConflict',
          defaultValue: 'Failed to save conflict resolution.',
        });
      } finally {
        setBusyRecordIds((prev) => ({ ...prev, [stagedRecordId]: false }));
      }
    },
    [migrationJobId, onConflictResolved, fetchRecords, activeOutcome, selectedEntityType]
  );

  const handleToggleImporterWins = useCallback(
    async (record: MigrationPreflightRecord, field: string, checked: boolean) => {
      const stagedRecordId = record.migrationStagedRecordId;
      const nextFields = checked
        ? [...new Set([...record.importerWinsFields, field])]
        : record.importerWinsFields.filter((item) => item !== field);

      setBusyRecordIds((prev) => ({ ...prev, [stagedRecordId]: true }));
      setMutationError(null);
      try {
        const updated = await setMigrationRecordImporterWinsFields(
          migrationJobId,
          stagedRecordId,
          nextFields
        );
        setRecords((prev) =>
          prev.map((item) =>
            item.migrationStagedRecordId === stagedRecordId
              ? {
                  ...item,
                  importerWinsFields: updated.importerWinsFields,
                  fieldDifferences: updated.fieldDifferences,
                }
              : item
          )
        );
      } catch (error) {
        setMutationError({
          error,
          key: 'importExport.migration.preflight.errors.updateImporterWins',
          defaultValue: 'Failed to update field override.',
        });
      } finally {
        setBusyRecordIds((prev) => ({ ...prev, [stagedRecordId]: false }));
      }
    },
    [migrationJobId]
  );

  const entityFilterOptions = useMemo(
    () => [
      {
        value: '',
        label: t('importExport.migration.preflight.records.allEntities', {
          defaultValue: 'All entities',
        }),
      },
      ...entityTypes.map((entityType) => ({
        value: entityType,
        label: migrationEntityLabel(entityType, t),
      })),
    ],
    [entityTypes, t]
  );

  const toggleExpandedDiffs = useCallback((stagedRecordId: string) => {
    setExpandedDiffIds((prev) => ({ ...prev, [stagedRecordId]: !prev[stagedRecordId] }));
  }, []);

  const resolutionActionLabel = (resolution: MigrationConflictResolution): string => {
    switch (resolution.action) {
      case 'match':
        return t('importExport.migration.preflight.records.resolvedMatched', {
          defaultValue: 'Resolved: matched target',
        });
      case 'create_new':
        return t('importExport.migration.preflight.records.resolvedCreateNew', {
          defaultValue: 'Resolved: create new',
        });
      case 'skip':
        return t('importExport.migration.preflight.records.resolvedSkipped', {
          defaultValue: 'Resolved: skipped',
        });
    }
  };

  const renderRecordsTable = () => {
    if (isLoading) {
      return (
        <div className="flex h-32 items-center justify-center">
          <Spinner size="md" />
        </div>
      );
    }

    if (records.length === 0) {
      const emptyCopy =
        activeOutcome === 'conflict'
          ? t('importExport.migration.preflight.records.noConflicts', {
              defaultValue: 'No unresolved conflicts.',
            })
          : t('importExport.migration.preflight.records.emptyGroup', {
              defaultValue: 'No staged records in this group.',
            });
      return (
        <p className="rounded-md border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
          {emptyCopy}
        </p>
      );
    }

    return (
      <div className="space-y-3">
        <div className="overflow-x-auto rounded-md border border-border bg-[rgb(var(--color-card))]">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>
                  {t('importExport.migration.preflight.records.columns.record', {
                    defaultValue: 'Record',
                  })}
                </TableHead>
                <TableHead>
                  {t('importExport.migration.preflight.records.columns.matchKey', {
                    defaultValue: 'Match key',
                  })}
                </TableHead>
                <TableHead>
                  {activeOutcome === 'conflict'
                    ? t('importExport.migration.preflight.records.columns.competingTargets', {
                        defaultValue: 'Competing records',
                      })
                    : t('importExport.migration.preflight.records.columns.target', {
                        defaultValue: 'Target record',
                      })}
                </TableHead>
                <TableHead className="text-right">
                  {t('importExport.migration.preflight.records.columns.actions', {
                    defaultValue: 'Actions',
                  })}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {records.map((record) => {
                const displayLabel = (label: string) => record.entityType === 'time_entries'
                  ? formatMigrationTimestamp(label, i18n.language)
                  : label;
                const recordId = record.migrationStagedRecordId;
                const isRowBusy = Boolean(busyRecordIds[recordId]);
                const matchKeyLabel = migrationMatchKeyLabel(record.plannedMatchKey, t);
                const selectableCandidates = record.conflictCandidates.filter((c) => c.selectable);
                const selectedValue = selectedTargets[recordId] ?? '';
                const hasDiffs = record.fieldDifferences.length > 0;
                const isDiffsExpanded = Boolean(expandedDiffIds[recordId]);

                return (
                  <Fragment key={recordId}>
                    <TableRow>
                      <TableCell className="align-top">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground">{displayLabel(record.recordLabel)}</span>
                            <Badge variant="outline" size="sm">
                              {migrationEntityLabel(record.entityType, t)}
                            </Badge>
                            {record.conflictResolution && record.plannedOutcome !== 'conflict' && (
                              <Badge variant="info" size="sm">
                                {resolutionActionLabel(record.conflictResolution)}
                              </Badge>
                            )}
                          </div>
                          {record.recordSubtitle && (
                            <p className="text-xs text-muted-foreground">{record.recordSubtitle}</p>
                          )}
                        </div>
                      </TableCell>

                      <TableCell className="align-top">
                        {matchKeyLabel ? (
                          <Badge variant="default-muted" size="sm">
                            {matchKeyLabel}
                          </Badge>
                        ) : (
                          <span className="text-sm text-muted-foreground">—</span>
                        )}
                      </TableCell>

                      <TableCell className="align-top">
                        {record.plannedOutcome === 'conflict' ? (
                          <ul className="space-y-1.5">
                            {record.conflictCandidates.map((candidate, idx) => (
                              <li
                                key={`${candidate.entityType}-${candidate.entityId}-${idx}`}
                                className="text-sm"
                              >
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-medium text-foreground">
                                    {candidate.displayName}
                                  </span>
                                  {!candidate.selectable && (
                                    <Badge variant="outline" size="sm">
                                      {candidate.entityType === 'staged_asset'
                                        ? t('importExport.migration.preflight.records.stagedRecordBadge', {
                                            defaultValue: 'Staged record',
                                          })
                                        : t('importExport.migration.preflight.records.tagClaimBadge', {
                                            defaultValue: 'Tag claim',
                                          })}
                                    </Badge>
                                  )}
                                </div>
                                {candidate.subtitle && (
                                  <p className="text-xs text-muted-foreground">{candidate.subtitle}</p>
                                )}
                              </li>
                            ))}
                          </ul>
                        ) : record.targetDisplayName ? (
                          <div className="space-y-0.5">
                            <div className="text-sm font-medium text-foreground">
                              {displayLabel(record.targetDisplayName)}
                            </div>
                            {record.targetSubtitle && (
                              <p className="text-xs text-muted-foreground">{record.targetSubtitle}</p>
                            )}
                          </div>
                        ) : (
                          <span className="text-sm text-muted-foreground">—</span>
                        )}
                      </TableCell>

                      <TableCell className="align-top text-right">
                        <div className="flex flex-col items-end gap-2">
                          {record.plannedOutcome === 'conflict' && canEdit && (
                            <div className="flex flex-wrap items-center justify-end gap-2">
                              {selectableCandidates.length > 0 && (
                                <>
                                  <div className="min-w-[200px] text-left">
                                    <CustomSelect
                                      id={`amp-conflict-target-select-${recordId}`}
                                      size="sm"
                                      value={selectedValue}
                                      disabled={isRowBusy}
                                      placeholder={t(
                                        'importExport.migration.preflight.records.chooseTargetPlaceholder',
                                        { defaultValue: 'Choose target…' }
                                      )}
                                      options={selectableCandidates.map((candidate) => ({
                                        value: `${candidate.entityType}:${candidate.entityId}`,
                                        label: candidate.displayName,
                                        ...(candidate.subtitle
                                          ? { dropdownHint: candidate.subtitle }
                                          : {}),
                                      }))}
                                      onValueChange={(nextVal) =>
                                        setSelectedTargets((prev) => ({
                                          ...prev,
                                          [recordId]: nextVal,
                                        }))
                                      }
                                    />
                                  </div>
                                  <Button
                                    id={`amp-conflict-match-button-${recordId}`}
                                    size="sm"
                                    variant="default"
                                    disabled={isRowBusy || !selectedValue}
                                    onClick={() => {
                                      const sepIdx = selectedValue.indexOf(':');
                                      if (sepIdx <= 0) return;
                                      const targetEntityType = selectedValue.slice(0, sepIdx);
                                      const targetEntityId = selectedValue.slice(sepIdx + 1);
                                      void handleResolveConflict(recordId, {
                                        action: 'match',
                                        targetEntityType,
                                        targetEntityId,
                                      });
                                    }}
                                  >
                                    {t('importExport.migration.preflight.records.useTarget', {
                                      defaultValue: 'Use target',
                                    })}
                                  </Button>
                                </>
                              )}
                              <Button
                                id={`amp-conflict-create-new-button-${recordId}`}
                                size="sm"
                                variant="outline"
                                disabled={isRowBusy}
                                onClick={() =>
                                  void handleResolveConflict(recordId, { action: 'create_new' })
                                }
                              >
                                {t('importExport.migration.preflight.records.createNew', {
                                  defaultValue: 'Create new',
                                })}
                              </Button>
                              <Button
                                id={`amp-conflict-skip-button-${recordId}`}
                                size="sm"
                                variant="ghost"
                                disabled={isRowBusy}
                                onClick={() =>
                                  void handleResolveConflict(recordId, { action: 'skip' })
                                }
                              >
                                {t('importExport.migration.preflight.records.skipRecord', {
                                  defaultValue: 'Skip',
                                })}
                              </Button>
                            </div>
                          )}

                          <div className="flex flex-wrap items-center justify-end gap-2">
                            {hasDiffs && (
                              <Button
                                id={`amp-toggle-diffs-button-${recordId}`}
                                size="sm"
                                variant="outline"
                                onClick={() => toggleExpandedDiffs(recordId)}
                              >
                                <span className="flex items-center gap-1">
                                  {isDiffsExpanded ? (
                                    <ChevronDown className="h-3.5 w-3.5" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5" />
                                  )}
                                  {t('importExport.migration.preflight.records.fieldDifferencesCount', {
                                    defaultValue: '{{count}} field differences',
                                    count: record.fieldDifferences.length,
                                  })}
                                </span>
                              </Button>
                            )}

                            {record.conflictResolution &&
                              record.plannedOutcome !== 'conflict' &&
                              canEdit && (
                                <Button
                                  id={`amp-conflict-reset-button-${recordId}`}
                                  size="sm"
                                  variant="ghost"
                                  disabled={isRowBusy}
                                  onClick={() => void handleResolveConflict(recordId, null)}
                                >
                                  {t('importExport.migration.preflight.records.resetResolution', {
                                    defaultValue: 'Reset resolution',
                                  })}
                                </Button>
                              )}
                          </div>
                        </div>
                      </TableCell>
                    </TableRow>

                    {hasDiffs && isDiffsExpanded && (
                      <TableRow className="bg-muted/30">
                        <TableCell colSpan={4} className="p-3">
                          <div className="overflow-x-auto rounded-md border border-border bg-[rgb(var(--color-card))]">
                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead>
                                    {t('importExport.migration.preflight.records.diffColumns.field', {
                                      defaultValue: 'Field',
                                    })}
                                  </TableHead>
                                  <TableHead>
                                    {t('importExport.migration.preflight.records.diffColumns.existing', {
                                      defaultValue: 'Existing',
                                    })}
                                  </TableHead>
                                  <TableHead>
                                    {t('importExport.migration.preflight.records.diffColumns.incoming', {
                                      defaultValue: 'Incoming',
                                    })}
                                  </TableHead>
                                  <TableHead>
                                    {t('importExport.migration.preflight.records.diffColumns.ownership', {
                                      defaultValue: 'Ownership',
                                    })}
                                  </TableHead>
                                  <TableHead>
                                    {t('importExport.migration.preflight.records.diffColumns.resolution', {
                                      defaultValue: 'Resolution',
                                    })}
                                  </TableHead>
                                  <TableHead className="text-right">
                                    {t('importExport.migration.preflight.records.diffColumns.override', {
                                      defaultValue: 'Override',
                                    })}
                                  </TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {record.fieldDifferences.map((diff) => {
                                  const overridable = isFieldOverridable(diff);
                                  const importerWinsChecked = record.importerWinsFields.includes(
                                    diff.field
                                  );
                                  const ownershipVariant =
                                    diff.ownership === 'rmm_owned'
                                      ? 'warning'
                                      : diff.ownership === 'importer_owned'
                                        ? 'info'
                                        : 'default-muted';
                                  const resolutionVariant =
                                    diff.resolution === 'apply_incoming'
                                      ? 'success'
                                      : 'default-muted';

                                  return (
                                    <TableRow key={diff.field}>
                                      <TableCell className="font-medium text-foreground">
                                        {migrationDiffFieldLabel(diff.field, t)}
                                      </TableCell>
                                      <TableCell>
                                        {diff.existingDisplayValue !== null ? (
                                          <span className="text-sm text-foreground">
                                            {diff.existingDisplayValue}
                                          </span>
                                        ) : (
                                          <span className="text-xs italic text-muted-foreground">
                                            {t('importExport.migration.preflight.records.emptyValue', {
                                              defaultValue: 'Empty',
                                            })}
                                          </span>
                                        )}
                                      </TableCell>
                                      <TableCell>
                                        {diff.incomingDisplayValue !== null ? (
                                          <span className="text-sm text-foreground">
                                            {diff.incomingDisplayValue}
                                          </span>
                                        ) : (
                                          <span className="text-xs italic text-muted-foreground">
                                            {t('importExport.migration.preflight.records.emptyValue', {
                                              defaultValue: 'Empty',
                                            })}
                                          </span>
                                        )}
                                      </TableCell>
                                      <TableCell>
                                        <Badge variant={ownershipVariant} size="sm">
                                          {migrationFieldOwnershipLabel(diff.ownership, t)}
                                        </Badge>
                                      </TableCell>
                                      <TableCell>
                                        <Badge variant={resolutionVariant} size="sm">
                                          {migrationFieldResolutionLabel(diff.resolution, t)}
                                        </Badge>
                                      </TableCell>
                                      <TableCell className="text-right">
                                        {overridable ? (
                                          <div className="inline-flex justify-end">
                                            <Checkbox
                                              id={`amp-importer-wins-${recordId}-${diff.field}`}
                                              size="sm"
                                              checked={importerWinsChecked}
                                              disabled={!canEdit || isRowBusy}
                                              label={t(
                                                'importExport.migration.preflight.records.importerWins',
                                                { defaultValue: 'Importer wins' }
                                              )}
                                              onChange={(event) =>
                                                void handleToggleImporterWins(
                                                  record,
                                                  diff.field,
                                                  event.target.checked
                                                )
                                              }
                                            />
                                          </div>
                                        ) : (
                                          <span className="text-xs text-muted-foreground">—</span>
                                        )}
                                      </TableCell>
                                    </TableRow>
                                  );
                                })}
                              </TableBody>
                            </Table>
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {t('importExport.migration.preflight.records.showingCount', {
              defaultValue: 'Showing {{shown}} of {{total}}',
              shown: records.length,
              total: totalCount,
            })}
          </span>
          {hasMore && (
            <Button
              id="amp-preflight-load-more-button"
              size="sm"
              variant="outline"
              disabled={isLoadingMore}
              onClick={handleLoadMore}
            >
              {isLoadingMore ? (
                <span className="flex items-center gap-2">
                  <Spinner size="sm" />
                  {t('importExport.migration.preflight.records.loadingMore', {
                    defaultValue: 'Loading…',
                  })}
                </span>
              ) : (
                t('importExport.migration.preflight.records.loadMore', {
                  defaultValue: 'Load more',
                })
              )}
            </Button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3" data-testid="amp-preflight-reconciliation-preview">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h4 className="text-sm font-medium text-foreground">
            {t('importExport.migration.preflight.records.title', {
              defaultValue: 'Reconciliation preview',
            })}
          </h4>
          <p className="text-xs text-muted-foreground">
            {t('importExport.migration.preflight.records.description', {
              defaultValue:
                'Inspect each staged record by planned outcome, resolve conflicts, and choose per-field overrides before running the migration.',
            })}
          </p>
        </div>
        {entityTypes.length > 1 && (
          <div className="w-full sm:w-56">
            <CustomSelect
              id="amp-preflight-entity-filter"
              size="sm"
              value={selectedEntityType}
              options={entityFilterOptions}
              onValueChange={handleEntityFilterChange}
              placeholder={t('importExport.migration.preflight.records.allEntities', {
                defaultValue: 'All entities',
              })}
            />
          </div>
        )}
      </div>

      {mutationError && (
        <Alert variant="destructive">
          <AlertDescription>{migrationDisplayErrorMessage(mutationError, t)}</AlertDescription>
        </Alert>
      )}
      {loadError && (
        <Alert variant="destructive">
          <AlertDescription>{migrationDisplayErrorMessage(loadError, t)}</AlertDescription>
        </Alert>
      )}

      <Tabs value={activeOutcome} onValueChange={handleTabChange}>
        <TabsList className="flex-wrap">
          {OUTCOME_TAB_ORDER.map((outcome) => {
            const count = outcomeCounts[outcome];
            return (
              <TabsTrigger
                key={outcome}
                id={`amp-preflight-tab-${outcome}`}
                value={outcome}
                className="flex items-center gap-2 text-sm"
              >
                <span>{migrationOutcomeLabel(outcome, t)}</span>
                <Badge
                  variant={outcome === 'conflict' && count > 0 ? 'error' : 'default-muted'}
                  size="sm"
                >
                  {count}
                </Badge>
              </TabsTrigger>
            );
          })}
        </TabsList>

        {OUTCOME_TAB_ORDER.map((outcome) => (
          <TabsContent key={outcome} value={outcome} className="pt-4">
            {activeOutcome === outcome && renderRecordsTable()}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
};

export default MigrationPreflightRecordsSection;
