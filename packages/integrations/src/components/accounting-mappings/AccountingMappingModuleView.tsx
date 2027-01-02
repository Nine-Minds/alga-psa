import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { paymentRuleCompatibility, fileTermRule } from '@alga-psa/shared/billingClients/paymentTermMapping';
import { paymentTermsLabels } from '@alga-psa/shared/billingClients/paymentPreferenceOptions';
import { MoreVertical } from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { SettingsList, SettingsRow } from '@alga-psa/ui/components/SettingsSection';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@alga-psa/ui/components/DropdownMenu';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import type { ExternalEntityMapping } from '@alga-psa/integrations/actions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import {
  AccountingMappingBulkCreateInput,
  AccountingMappingBulkCreateResult,
  AccountingMappingContext,
  AccountingMappingEntityOption,
  AccountingMappingModule,
  AccountingMappingOverrides
} from './types';
import { AccountingMappingDialog } from './AccountingMappingDialog';
import { AccountingMappingBulkGrid } from './AccountingMappingBulkGrid';
import { bulkSaveErrorMessage, isConnectionLostError } from './bulkSaveErrorMessage';
import { findUnmappedActiveTaxRegions } from '../xero/xeroTaxMappingGaps';
import type { ColumnDefinition } from '@alga-psa/types';

type DisplayMapping = ExternalEntityMapping & {
  algaName?: string;
  externalName?: string;
  termCompatibility?: ReturnType<typeof paymentRuleCompatibility>;
  /**
   * Set only for modules with an externalTarget config: the stored target no
   * longer exists in the live provider catalog (legacy code that stopped
   * resolving, archived record). Rendered as an explicit invalid state that
   * demands a re-selection.
   */
  externalTargetMissing?: boolean;
};

type AccountingMappingModuleViewProps = {
  module: AccountingMappingModule;
  context: AccountingMappingContext;
  realmLabel?: string;
  onUnmappedActiveCountChange?: (moduleId: string, count: number) => void;
};

export function AccountingMappingModuleView({
  module,
  context,
  realmLabel,
  onUnmappedActiveCountChange
}: AccountingMappingModuleViewProps) {
  const { t } = useTranslation('msp/integrations');
  const { t: tBilling } = useTranslation('features/billing');
  const overrides = useOverrides(module, context);

  const [mappings, setMappings] = useState<DisplayMapping[]>([]);
  const [algaOptions, setAlgaOptions] = useState<AccountingMappingEntityOption[]>([]);
  const [externalOptions, setExternalOptions] = useState<AccountingMappingEntityOption[]>([]);
  const [bulkMode, setBulkMode] = useState(false);
  // Searched modules read every Alga entity only for the bulk grid, whose rows are those entities.
  const [bulkAlgaOptions, setBulkAlgaOptions] = useState<AccountingMappingEntityOption[] | null>(null);
  const [bulkLoadError, setBulkLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  // A failed silent reload. Kept apart from `error`, which replaces the view and
  // would unmount the bulk grid along with the user's edits.
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingMapping, setEditingMapping] = useState<DisplayMapping | null>(null);
  const [initialAlgaEntityId, setInitialAlgaEntityId] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const loadData = useCallback(async (options?: { silent?: boolean }) => {
    // A silent reload keeps the current view mounted (the bulk grid must keep
    // its per-row errors across the post-save refresh).
    if (!options?.silent) setIsLoading(true);
    setError(null);
    try {
      const result = overrides?.loadData
        ? await overrides.loadData(context)
        : await module.load(context);

      // A searched Alga side is named only for the entities that hold a mapping.
      const algaEntities = module.algaSearch
        ? await module.algaSearch.resolve(
            Array.from(new Set(result.mappings.map((mapping) => mapping.alga_entity_id)))
          )
        : result.algaEntities;

      const paymentLabels = module.algaEntityType === 'payment_term'
        ? paymentTermsLabels(tBilling)
        : null;
      const inactiveSuffix = t('integrations.accounting.modules.alga.inactiveSuffix', {
        defaultValue: 'Inactive'
      });
      const labeledEntities = module.algaEntityType === 'payment_term'
        ? algaEntities.map(term => {
            const baseName = paymentLabels?.[term.id] ?? term.name;
            return term.active === false
              ? { ...term, name: `${baseName} (${tBilling('namedTerms.archived', { defaultValue: 'Archived' })})` }
              : { ...term, name: baseName };
          })
        : algaEntities.map(entity => {
            if (entity.active !== false) return entity;
            const suffixToken = `(${inactiveSuffix})`;
            const baseName = entity.baseName ?? entity.name;
            return {
              ...entity,
              baseName,
              name: entity.name.endsWith(suffixToken) ? entity.name : `${entity.name} ${suffixToken}`
            };
          });
      setAlgaOptions(labeledEntities);
      setExternalOptions(result.externalEntities);

      const display = enrichMappings(
        result.mappings,
        labeledEntities,
        result.externalEntities,
        module
      );
      setMappings(display);
      setReloadError(null);
      return result.mappings;
    } catch (loadError) {
      if (!options?.silent) {
        setError(getErrorMessage(loadError));
      } else {
        setReloadError(
          isConnectionLostError(loadError)
            ? t('errors.mappings.loadFailed', { defaultValue: 'Unable to load mapping data. Please try again.' })
            : getErrorMessage(loadError)
        );
      }
      return null;
    } finally {
      if (!options?.silent) setIsLoading(false);
    }
  }, [context, module, overrides, t, tBilling]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const algaSearch = module.algaSearch;
  useEffect(() => {
    if (!bulkMode || !algaSearch || bulkAlgaOptions) return;
    let cancelled = false;
    setBulkLoadError(null);
    algaSearch
      .loadAll(context)
      .then((options) => {
        if (!cancelled) setBulkAlgaOptions(options);
      })
      .catch((loadError) => {
        if (!cancelled) setBulkLoadError(getErrorMessage(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [bulkMode, algaSearch, bulkAlgaOptions, context]);

  const handleCreateOrUpdate = useCallback(
    async (rawInput: {
      algaEntityId: string;
      externalEntityId: string;
      metadata?: Record<string, unknown> | null;
      mappingId?: string;
    }) => {
      // Metadata is tri-state from here down, and each state means something
      // different to the server: an object sets it, null clears it, undefined
      // leaves the stored value alone.
      //
      // Only the JSON editor can express metadata, and it is seeded from the
      // stored row, so what it returns is the user's whole intent — including
      // an emptied editor, which is a real request to clear. Without the editor
      // the dialog always reports null, and that must NOT be read as "delete
      // everything": module-owned keys (a service's classId, an invoice's
      // chargeLineMappings) are written elsewhere and would be lost on any edit.
      const existingMetadata = rawInput.mappingId
        ? mappings.find((mapping) => mapping.id === rawInput.mappingId)?.metadata
        : undefined;
      const baseMetadata: Record<string, unknown> | null | undefined =
        module.metadata?.enableJsonEditor
          ? rawInput.metadata
          : (rawInput.metadata ?? (existingMetadata as Record<string, unknown> | null | undefined));

      // Persist the selected option's label so the mapping stays readable even
      // when a later catalog load misses this id (pseudo codes, other realm,
      // entity deactivated upstream).
      const externalOption = externalOptions.find((option) => option.id === rawInput.externalEntityId);
      const externalDisplayName = externalOption?.storedName ?? externalOption?.name;

      const metadataForSave: Record<string, unknown> | null | undefined = externalDisplayName
        ? { ...(baseMetadata ?? {}), externalDisplayName }
        : baseMetadata;

      const input = { ...rawInput, metadata: metadataForSave };

      if (input.mappingId) {
        if (overrides?.updateMapping) {
          await overrides.updateMapping(context, input.mappingId, {
            alga_entity_id: input.algaEntityId,
            external_entity_id: input.externalEntityId,
            metadata: input.metadata
          });
        } else {
          await module.update(context, input.mappingId, {
            externalEntityId: input.externalEntityId,
            metadata: input.metadata
          });
        }
      } else {
        if (overrides?.createMapping) {
          await overrides.createMapping(context, {
            integration_type: module.adapterType,
            alga_entity_type: module.algaEntityType,
            alga_entity_id: input.algaEntityId,
            external_entity_id: input.externalEntityId,
            external_realm_id: context.realmId ?? null,
            metadata: input.metadata
          });
        } else {
          await module.create(context, {
            algaEntityId: input.algaEntityId,
            externalEntityId: input.externalEntityId,
            metadata: input.metadata
          });
        }
      }
      await loadData();
    },
    [context, externalOptions, loadData, mappings, module, overrides]
  );

  const handleBulkSave = useCallback(
    async (inputs: AccountingMappingBulkCreateInput[]): Promise<AccountingMappingBulkCreateResult[]> => {
      // Persist the picked option's label, like the single-create path does.
      const withMetadata = inputs.map((input) => {
        const externalOption = externalOptions.find((option) => option.id === input.externalEntityId);
        const externalDisplayName = externalOption?.storedName ?? externalOption?.name;
        return {
          ...input,
          metadata: externalDisplayName ? { ...(input.metadata ?? {}), externalDisplayName } : input.metadata
        };
      });

      let results: AccountingMappingBulkCreateResult[] = [];
      // Rows whose request failed without a per-row answer from the server: any
      // of them may have been saved, so only the reload can say.
      const unanswered = new Map<string, unknown>();
      let freshMappings: ExternalEntityMapping[] | null = null;
      try {
        if (module.createMany && !overrides?.createMapping) {
          // One request for the whole batch; the module reports per-row outcomes.
          results = await module.createMany(context, withMetadata);
        } else {
          // Sequential fallback (module without createMany, or test overrides):
          // each row's failure is captured and never stops the others.
          for (const input of withMetadata) {
            try {
              if (overrides?.createMapping) {
                await overrides.createMapping(context, {
                  integration_type: module.adapterType,
                  alga_entity_type: module.algaEntityType,
                  alga_entity_id: input.algaEntityId,
                  external_entity_id: input.externalEntityId,
                  external_realm_id: context.realmId ?? null,
                  metadata: input.metadata
                });
                results.push({ algaEntityId: input.algaEntityId, ok: true });
              } else {
                const mapping = await module.create(context, input);
                results.push({ algaEntityId: input.algaEntityId, ok: true, mapping });
              }
            } catch (rowError) {
              if (isConnectionLostError(rowError)) unanswered.set(input.algaEntityId, rowError);
              results.push({
                algaEntityId: input.algaEntityId,
                ok: false,
                error: getErrorMessage(rowError)
              });
            }
          }
        }
      } catch (saveError) {
        for (const input of withMetadata) unanswered.set(input.algaEntityId, saveError);
        results = withMetadata.map((input) => ({ algaEntityId: input.algaEntityId, ok: false }));
      } finally {
        freshMappings = await loadData({ silent: true });
      }

      return results.map((result) => {
        if (!unanswered.has(result.algaEntityId)) return result;
        const input = withMetadata.find((candidate) => candidate.algaEntityId === result.algaEntityId);
        const saved = freshMappings?.some(
          (mapping) =>
            mapping.alga_entity_id === result.algaEntityId &&
            (module.externalTarget
              ? module.externalTarget.optionIdForMapping(mapping)
              : mapping.external_entity_id) === input?.externalEntityId
        );
        return saved
          ? { algaEntityId: result.algaEntityId, ok: true }
          : {
              algaEntityId: result.algaEntityId,
              ok: false,
              error: bulkSaveErrorMessage(unanswered.get(result.algaEntityId), t)
            };
      });
    },
    [context, externalOptions, loadData, module, overrides, t]
  );

  const mappedAlgaIds = useMemo(
    () => new Set(mappings.map((mapping) => mapping.alga_entity_id)),
    [mappings]
  );

  const unmappedActiveEntities = useMemo(() => {
    if (!module.unmappedActiveWarning) return [];
    return findUnmappedActiveTaxRegions(algaOptions, mappings);
  }, [module.unmappedActiveWarning, algaOptions, mappings]);

  useEffect(() => {
    if (!module.unmappedActiveWarning || isLoading || error) return;
    onUnmappedActiveCountChange?.(module.id, unmappedActiveEntities.length);
  }, [
    module.id,
    module.unmappedActiveWarning,
    isLoading,
    error,
    unmappedActiveEntities.length,
    onUnmappedActiveCountChange
  ]);

  const bulkEntities = useMemo(() => {
    const source = algaSearch ? bulkAlgaOptions ?? [] : algaOptions;
    if (module.algaEntityType === 'payment_term') return source;
    return source.filter((entity) => entity.active !== false || mappedAlgaIds.has(entity.id));
  }, [algaSearch, bulkAlgaOptions, algaOptions, module.algaEntityType, mappedAlgaIds]);

  const handleDelete = useCallback(async () => {
    if (!pendingDeleteId) return;
    try {
      if (overrides?.deleteMapping) {
        await overrides.deleteMapping(context, pendingDeleteId);
      } else {
        await module.remove(context, pendingDeleteId);
      }
      setPendingDeleteId(null);
      setConfirmOpen(false);
      await loadData();
    } catch (deleteError) {
      setError(getErrorMessage(deleteError));
    }
  }, [context, loadData, module, overrides, pendingDeleteId, t]);

  const columns = useMemo<ColumnDefinition<DisplayMapping>[]>(
    () => [
      {
        title: module.labels.algaColumn,
        dataIndex: 'algaName',
        kind: 'name',
        render: (_value: unknown, record: DisplayMapping) =>
          record.algaName ?? record.alga_entity_id ?? t('integrations.accounting.moduleView.notAvailable', { defaultValue: 'N/A' })
      },
      {
        title: module.labels.externalColumn,
        dataIndex: 'externalName',
        kind: 'text',
        keep: 1,
        render: (_value: unknown, record: DisplayMapping) => {
          const name =
            record.externalName ?? record.external_entity_id ??
            t('integrations.accounting.moduleView.notAvailable', { defaultValue: 'N/A' });
          if (record.termCompatibility === 'partial') {
            return <div>{name}<p className="text-xs text-muted-foreground">{tBilling('namedTerms.partialMatch', { defaultValue: 'The payment term is exported when both rules give the same due date. Otherwise, only the due date is exported.' })}</p></div>;
          }
          if (record.termCompatibility === 'none') {
            return <div>{name}<p className="text-xs text-[rgb(var(--badge-warning-text))]">{tBilling('namedTerms.incompatible', { defaultValue: 'The mapped term has a different or unknown rule. Only the due date will be exported. Check that the rules match, then save the mapping again.' })}</p></div>;
          }
          if (record.externalTargetMissing && module.externalTarget) {
            return (
              <div className="space-y-fact" data-testid={`${module.id}-invalid-target-${record.id}`}>
                <span>{name}</span>
                <p className="text-xs text-[rgb(var(--badge-warning-text))]">
                  {module.externalTarget.invalidNotice}
                </p>
              </div>
            );
          }
          return name;
        }
      },
      ...(module.metadata?.fields ?? []).map((field): ColumnDefinition<DisplayMapping> => ({
        title: field.columnLabel ?? field.label,
        dataIndex: `metadata.${field.key}`,
        kind: 'text',
        keep: 2,
        render: (_value: unknown, record: DisplayMapping) => {
          const value = (record.metadata as Record<string, unknown> | null | undefined)?.[field.key];
          return typeof value === 'string' && value.trim()
            ? value
            : t('integrations.accounting.moduleView.notAvailable', { defaultValue: 'N/A' });
        }
      })),
      {
        title: t('integrations.accounting.moduleView.actionsColumn', { defaultValue: 'Actions' }),
        dataIndex: 'id',
        kind: 'actions',
        keep: 'always',
        sortable: false,
        render: (_value: unknown, record: DisplayMapping) => {
          const editMenuId = module.elements?.editMenuPrefix
            ? `${module.elements.editMenuPrefix}${record.id}`
            : undefined;
          const deleteMenuId = module.elements?.deleteMenuPrefix
            ? `${module.elements.deleteMenuPrefix}${record.id}`
            : undefined;

          return (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  id={`${module.id}-actions-${record.id}`}
                  variant="ghost"
                  className="h-control w-control p-0"
                  onClick={(event) => event.stopPropagation()}
                >
                  <span className="sr-only">{t('integrations.accounting.moduleView.openMenu', { defaultValue: 'Open menu' })}</span>
                  <MoreVertical className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  id={editMenuId}
                  onClick={(event) => {
                    event.stopPropagation();
                    setEditingMapping(record);
                    setInitialAlgaEntityId(null);
                    setDialogOpen(true);
                  }}
                >
                  {t('integrations.accounting.moduleView.edit', { defaultValue: 'Edit' })}
                </DropdownMenuItem>
                <DropdownMenuItem
                  id={deleteMenuId}
                  className="text-red-600 focus:text-red-600"
                  onClick={(event) => {
                    event.stopPropagation();
                    setPendingDeleteId(record.id);
                    setConfirmOpen(true);
                  }}
                >
                  {t('integrations.accounting.moduleView.delete', { defaultValue: 'Delete' })}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          );
        }
      }
    ],
    [module.labels, module.elements, module.id, module.metadata?.fields, t, tBilling]
  );

  if (isLoading) {
    return <div>{t('integrations.accounting.moduleView.loading', { defaultValue: 'Loading mappings…' })}</div>;
  }

  if (error) {
    return <div className="text-red-600">{error}</div>;
  }

  const deleteMessage = module.labels.deleteConfirmation.message({
    algaName: mappings.find((mapping) => mapping.id === pendingDeleteId)?.algaName,
    externalName: mappings.find((mapping) => mapping.id === pendingDeleteId)?.externalName
  });

  const addButtonId = module.elements?.addButton ?? `${module.id}-add-button`;
  const bulkButtonId = module.elements?.bulkButton ?? `${module.id}-bulk-map-button`;
  const tableId = module.elements?.table ?? `${module.id}-mappings-table`;
  const deleteDialogPrefix =
    module.elements?.deleteDialogPrefix ?? `${module.id}-delete-dialog`;

  return (
    <div className="space-y-block">
      {module.labels.description && (
        <p className="text-sm text-muted-foreground">{module.labels.description}</p>
      )}
      {module.unmappedActiveWarning && unmappedActiveEntities.length > 0 ? (
        <Alert id={module.unmappedActiveWarning.alertId} variant="warning">
          <AlertTitle>
            {module.unmappedActiveWarning.title(unmappedActiveEntities.length)}
          </AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-toolbar">
            <span>
              {module.unmappedActiveWarning.description(
                unmappedActiveEntities.map((region) => ({
                  id: region.regionCode,
                  name: region.regionName
                }))
              )}
            </span>
            {!bulkMode && module.unmappedActiveWarning.actionLabel ? (
              <Button
                id={`${module.unmappedActiveWarning.alertId}-action`}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  if (unmappedActiveEntities.length === 1) {
                    setEditingMapping(null);
                    setInitialAlgaEntityId(unmappedActiveEntities[0].regionCode);
                    setDialogOpen(true);
                  } else {
                    setBulkMode(true);
                  }
                }}
              >
                {module.unmappedActiveWarning.actionLabel}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      <SettingsList>
        <SettingsRow className="justify-end">
          <Button
            id={bulkButtonId}
            variant="outline"
            onClick={() => setBulkMode((current) => !current)}
          >
            {bulkMode
              ? t('integrations.accounting.bulk.exit', { defaultValue: 'Back to mappings' })
              : t('integrations.accounting.bulk.button', { defaultValue: 'Bulk map' })}
          </Button>
          <CreateButton
            id={addButtonId}
            onClick={() => {
              setEditingMapping(null);
              setInitialAlgaEntityId(null);
              setDialogOpen(true);
            }}
            label={module.labels.addButton}
          />
        </SettingsRow>

        {bulkMode && algaSearch && bulkLoadError ? (
          <div className="text-destructive">{bulkLoadError}</div>
        ) : bulkMode && algaSearch && !bulkAlgaOptions ? (
          <div>{t('integrations.accounting.moduleView.loading', { defaultValue: 'Loading mappings…' })}</div>
        ) : bulkMode ? (
          <>
            {reloadError ? (
              <Alert variant="destructive">
                <AlertDescription className="flex flex-wrap items-center justify-between gap-toolbar">
                  <span>{reloadError}</span>
                  <Button
                    id={`${module.id}-bulk-reload`}
                    variant="outline"
                    size="sm"
                    onClick={() => void loadData({ silent: true })}
                  >
                    {t('common:actions.refresh', { defaultValue: 'Refresh' })}
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}
            <AccountingMappingBulkGrid
              module={module}
              algaEntities={bulkEntities}
              externalEntities={externalOptions}
              mappings={mappings}
              onSave={handleBulkSave}
            />
          </>
        ) : mappings.length === 0 ? (
          <div className="rounded-md border border-dashed p-empty text-center text-sm text-muted-foreground">
            {t('integrations.accounting.moduleView.noMappings', { defaultValue: 'No mappings found.' })}
          </div>
        ) : (
          <DataTable
            id={tableId}
            data={mappings}
            columns={columns}
            pagination
          />
        )}
      </SettingsList>

      {dialogOpen ? (
        <AccountingMappingDialog
          module={module}
          context={context}
          isOpen={dialogOpen}
          existingMapping={editingMapping ?? undefined}
          initialAlgaEntityId={initialAlgaEntityId}
          onClose={() => {
            setDialogOpen(false);
            setInitialAlgaEntityId(null);
          }}
          onSubmit={handleCreateOrUpdate}
          algaEntities={algaOptions}
          externalEntities={externalOptions}
          mappedAlgaIds={mappedAlgaIds}
          realmLabel={realmLabel}
        />
      ) : null}

      {confirmOpen && pendingDeleteId ? (
        <ConfirmationDialog
          isOpen={confirmOpen}
          onClose={() => setConfirmOpen(false)}
          onConfirm={handleDelete}
          title={module.labels.deleteConfirmation.title}
          message={deleteMessage}
          confirmLabel={module.labels.deleteConfirmation.confirmLabel ?? t('integrations.accounting.moduleView.delete', { defaultValue: 'Delete' })}
          cancelLabel={module.labels.deleteConfirmation.cancelLabel ?? t('integrations.accounting.dialog.cancel', { defaultValue: 'Cancel' })}
          isConfirming={false}
          id={`${deleteDialogPrefix}-${pendingDeleteId!}`}
        />
      ) : null}
    </div>
  );
}

function enrichMappings(
  mappings: ExternalEntityMapping[],
  algaEntities: AccountingMappingEntityOption[],
  externalEntities: AccountingMappingEntityOption[],
  module: AccountingMappingModule
): DisplayMapping[] {
  const algaLookup = new Map(algaEntities.map((entity) => [entity.id, entity.name]));
  const externalLookup = new Map(externalEntities.map((entity) => [entity.id, entity.name]));

  return mappings.map((mapping) => {
    // Multi-catalog modules address options by (kind, code) — a bare code is
    // ambiguous because an Item Code and an Account Code can be equal strings.
    const lookupId = module.externalTarget
      ? module.externalTarget.optionIdForMapping(mapping)
      : mapping.external_entity_id;
    const liveName = externalLookup.get(lookupId);

    return {
      ...mapping,
      algaName: algaLookup.get(mapping.alga_entity_id),
      termCompatibility: module.algaEntityType === 'payment_term' ? paymentRuleCompatibility(
        algaEntities.find(option => option.id === mapping.alga_entity_id)?.rule,
        module.adapterType === 'quickbooks_online'
          ? externalEntities.find(option => option.id === lookupId)?.rule
          : fileTermRule(lookupId, mapping.metadata?.paymentTermRule, mapping.alga_entity_id),
      ) : undefined,
      // The live catalog wins — it is the current truth. The name captured when
      // the mapping was saved is the fallback, and it is the only thing standing
      // between the user and a bare QuickBooks id once the catalog stops carrying
      // the entity: deactivated tax codes, a realm switch, the AST pseudo codes.
      externalName: liveName ?? readExternalDisplayName(mapping.metadata),
      externalTargetMissing: Boolean(module.externalTarget) && liveName === undefined
    };
  });
}

function readExternalDisplayName(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const value = (metadata as Record<string, unknown>).externalDisplayName;
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function useOverrides(
  module: AccountingMappingModule,
  context: AccountingMappingContext
): AccountingMappingOverrides | undefined {
  return useMemo(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }
    if (module.resolveOverrides) {
      return module.resolveOverrides(context);
    }

    const globalAny = window as typeof window & {
      __ALGA_PLAYWRIGHT_ACCOUNTING__?: Record<string, any>;
      __ALGA_PLAYWRIGHT_QBO__?: Record<string, any>;
    };

    const genericOverrides =
      globalAny.__ALGA_PLAYWRIGHT_ACCOUNTING__?.[module.adapterType]?.[module.id];
    if (genericOverrides) {
      return genericOverrides;
    }

    if (module.overridesKey) {
      const keyed =
        globalAny.__ALGA_PLAYWRIGHT_ACCOUNTING__?.[module.overridesKey] ??
        globalAny.__ALGA_PLAYWRIGHT_QBO__?.[module.overridesKey];
      if (keyed) {
        return keyed;
      }
    }

    return undefined;
  }, [context, module]);
}
