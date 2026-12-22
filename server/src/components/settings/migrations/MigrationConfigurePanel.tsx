'use client';

import { MigrationExclusions } from './MigrationRecordTypePicker';

import { translateMigrationMessage } from './migrationMessages';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import Spinner from '@alga-psa/ui/components/Spinner';
import {
  getMigrationConfigurationOptions,
  saveMigrationConfiguration,
  type MigrationConfigurationOptions,
} from '@/lib/migrations/migrationActions';
import { pruneTicketBoardSelections, ticketBoardSelectionErrors } from '@/lib/migrations/ticketBoardSelections';
import type { TicketMigrationConfiguration, MigrationJobDetails } from '@/lib/migrations/types';
import { migrationAssetTypeLabel, migrationDisplayErrorMessage, type MigrationDisplayError, migrationFieldKindLabel } from './migrationUi';

export function seedCustomAssetFieldMappings(
  mapping: Record<string, string>,
  existing: Record<string, Record<string, string>>,
  assetTypes: MigrationConfigurationOptions['assetTypes'],
  sourceFields: MigrationConfigurationOptions['packageAssetCustomFields']
): Record<string, Record<string, string>> {
  const eligibleSlugs = new Set(Object.values(mapping).filter((slug) => {
    const type = assetTypes.find((candidate) => candidate.slug === slug);
    return Boolean(type && !type.isBuiltin && type.fields.length > 0);
  }));
  const seeded: Record<string, Record<string, string>> = {};
  for (const slug of eligibleSlugs) {
    const type = assetTypes.find((candidate) => candidate.slug === slug);
    const sources = sourceFields.filter((field) => Object.entries(mapping).some(([sourceType, targetSlug]) => sourceType === field.assetTypeName && targetSlug === slug));
    const currentNames = new Set(sources.map((source) => source.fieldName));
    const previous = existing[slug] ?? {};
    seeded[slug] = Object.fromEntries(Object.entries(previous).filter(([sourceName]) => currentNames.has(sourceName)));
    if (Object.prototype.hasOwnProperty.call(existing, slug)) continue;
    const suggested = Object.fromEntries(sources.flatMap((source) => {
      const matches = (type?.fields ?? []).filter((field) => normalizeName(field.key) === normalizeName(source.fieldName) || normalizeName(field.label) === normalizeName(source.fieldName));
      return matches.length === 1 ? [[source.fieldName, matches[0].key]] : [];
    }));
    seeded[slug] = { ...seeded[slug], ...suggested };
  }
  return seeded;
}

interface MigrationConfigurePanelProps {
  details: MigrationJobDetails;
  /** Called after a successful save so the parent can refresh job state. */
  onSaved: () => Promise<void> | void;
}

/**
 * Operator-supplied reference data for the staged entities: ticket board,
 * status/priority mappings, asset type mappings, and default clients. Sections
 * only appear for entity types the package actually staged.
 */
const MigrationConfigurePanel = ({ details, onSaved }: MigrationConfigurePanelProps): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const { t: tAssets } = useTranslation('msp/assets');
  const [options, setOptions] = useState<MigrationConfigurationOptions | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<MigrationDisplayError | null>(null);

  const [ticketDefaults, setTicketDefaults] = useState<Partial<TicketMigrationConfiguration>>({});
  const [categoryMapping, setCategoryMapping] = useState<NonNullable<TicketMigrationConfiguration['categoryMapping']>>({});
  const [boardChanged, setBoardChanged] = useState(false);
  const [boardId, setBoardId] = useState('');
  const [defaultRequesterClientId, setDefaultRequesterClientId] = useState('');
  const [defaultAssigneeId, setDefaultAssigneeId] = useState('');
  const [statusMapping, setStatusMapping] = useState<Record<string, string>>({});
  const [priorityMapping, setPriorityMapping] = useState<Record<string, string>>({});
  const [assetTypeMapping, setAssetTypeMapping] = useState<Record<string, string>>({});
  const [assetStatusMapping, setAssetStatusMapping] = useState<Record<string, string>>({});
  const [assetVendorMapping, setAssetVendorMapping] = useState<Record<string, string>>({});
  const [technicianMapping, setTechnicianMapping] = useState<Record<string, string>>({});
  const [checkoutUserMapping, setCheckoutUserMapping] = useState<Record<string, string>>({});
  const [customFieldMapping, setCustomFieldMapping] = useState<Record<string, Record<string, string>>>({});
  const [defaultClientId, setDefaultClientId] = useState('');
  const [productServiceTypeId, setProductServiceTypeId] = useState('');

  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<MigrationDisplayError | null>(null);
  const [saveSucceeded, setSaveSucceeded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setLoadError(null);

    getMigrationConfigurationOptions(details.migrationJobId)
      .then((loaded) => {
        if (cancelled) {
          return;
        }
        setOptions(loaded);

        // Seed form state from the saved configuration.
        const configuration = details.configuration;
        setBoardId(configuration.tickets?.boardId ?? '');
        setDefaultRequesterClientId(configuration.tickets?.defaultRequesterClientId ?? '');
        setDefaultAssigneeId(configuration.tickets?.defaultAssigneeId ?? '');
        const saved = configuration.tickets;
        const choices = loaded.ticketChoicesByBoard?.[saved?.boardId ?? ''] ?? { statuses: [], priorities: [], categories: [] };
        const valid = saved ? pruneTicketBoardSelections(saved, choices) : undefined;
        setBoardChanged(Boolean(saved && ticketBoardSelectionErrors(saved, choices).length));
        setStatusMapping(valid?.statusMapping ?? {});
        setPriorityMapping(valid?.priorityMapping ?? {});
        setCategoryMapping(valid?.categoryMapping ?? {});
        setTicketDefaults({ defaultStatusId: valid?.defaultStatusId, defaultPriorityId: valid?.defaultPriorityId, defaultCategoryId: valid?.defaultCategoryId, defaultSubcategoryId: valid?.defaultSubcategoryId });
        setAssetTypeMapping(configuration.assets?.assetTypeMapping ?? {});
        // Pre-seed asset status mapping from saved config, exact slug/label match, then kind match.
        const savedAssetStatusMapping = configuration.assets?.statusMapping ?? {};
        const seededAssetStatusMapping: Record<string, string> = { ...savedAssetStatusMapping };
        for (const item of loaded.packageAssetStatuses ?? []) {
          if (Object.prototype.hasOwnProperty.call(seededAssetStatusMapping, item.name)) continue;
          const slugCandidate = normalizeName(item.name);
          const exact = (loaded.assetStatuses ?? []).find(
            (s) => s.slug.toLowerCase() === slugCandidate || s.label.toLowerCase() === item.name.toLowerCase()
          );
          if (exact) {
            seededAssetStatusMapping[item.name] = exact.slug;
          } else if (item.statusKind) {
            const byKind = (loaded.assetStatuses ?? []).find(
              (s) => s.kind.toLowerCase() === item.statusKind!.toLowerCase()
            );
            if (byKind) seededAssetStatusMapping[item.name] = byKind.slug;
          }
        }
        setAssetStatusMapping(seededAssetStatusMapping);
        setAssetVendorMapping(configuration.assets?.vendorMapping ?? {});
        // Pre-seed MSP user checkout holder mapping by email/username match.
        const savedCheckoutUserMapping = configuration.checkouts?.userMapping ?? {};
        const seededCheckoutUserMapping: Record<string, string> = { ...savedCheckoutUserMapping };
        for (const holder of loaded.packageCheckoutUsers ?? []) {
          if (Object.prototype.hasOwnProperty.call(seededCheckoutUserMapping, holder.key)) continue;
          const keyLower = holder.key.toLowerCase();
          const matchedUser = (loaded.users ?? []).find(
            (u) =>
              (holder.email && u.email?.toLowerCase() === holder.email.toLowerCase()) ||
              u.email?.toLowerCase() === keyLower ||
              u.username?.toLowerCase() === keyLower
          );
          if (matchedUser) {
            seededCheckoutUserMapping[holder.key] = matchedUser.id;
          }
        }
        setCheckoutUserMapping(seededCheckoutUserMapping);
        setTechnicianMapping(configuration.technicians?.userMapping ?? {});
        const savedFieldMapping = configuration.assets?.customFieldMapping ?? {};
        setCustomFieldMapping(seedCustomAssetFieldMappings(configuration.assets?.assetTypeMapping ?? {}, savedFieldMapping, loaded.assetTypes, loaded.packageAssetCustomFields));
        setDefaultClientId(configuration.defaultClientId ?? '');
        setProductServiceTypeId(configuration.products?.serviceTypeId ?? '');
      })
      .catch((error) => {
        if (!cancelled) {
          setLoadError({ error, key: 'importExport.migration.configure.errors.loadOptions', defaultValue: 'Failed to load configuration options.' });
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [details.migrationJobId, details.configuration]);

  const hasTickets = options?.stagedEntityTypes.includes('tickets') ?? false;
  const hasAssets = options?.stagedEntityTypes.includes('assets') ?? false;
  const hasCheckouts = options?.stagedEntityTypes.includes('checkouts') ?? false;
  const hasProducts = options?.stagedEntityTypes.includes('products') ?? false;
  const hasOrphanCandidates =
    (options?.stagedEntityTypes.includes('contacts') ?? false) || hasAssets;

  const boardOptions = useMemo(
    () => (options?.boards ?? []).map((board) => ({ value: board.id, label: board.name })),
    [options]
  );
  const choices = options?.ticketChoicesByBoard?.[boardId];
  const statusOptions = (choices?.statuses ?? []).map((row) => ({ value: row.id, label: row.name }));
  const priorityOptions = (choices?.priorities ?? []).map((row) => ({ value: row.id, label: row.name }));
  const categoryOptions = (choices?.categories ?? []).filter((row) => !row.parentId).map((row) => ({ value: row.id, label: row.name }));
  const subcategoryOptions = (parent?: string | null) => (choices?.categories ?? []).filter((row) => Boolean(parent) && row.parentId === parent).map((row) => ({ value: row.id, label: row.name }));
  const assetTypeOptions = useMemo(
    () => (options?.assetTypes ?? []).map((assetType) => ({ value: assetType.slug, label: migrationAssetTypeLabel(assetType, tAssets) })),
    [options, tAssets]
  );
  const assetStatusOptions = useMemo(
    () => (options?.assetStatuses ?? []).map((status) => ({ value: status.slug, label: `${status.label} (${status.kind})` })),
    [options]
  );
  const vendorOptions = useMemo(
    () => (options?.vendors ?? []).map((vendor) => ({ value: vendor.id, label: vendor.name })),
    [options]
  );
  // Default clients are picked by server search; the panel never loads the tenant's client list.
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const userOptions = useMemo(
    () => (options?.users ?? []).map((user) => ({ value: user.id, label: user.name })),
    [options]
  );
  const technicianOptions = useMemo(() => {
    const eligible = new Set(options?.technicianUserIds);
    return userOptions.filter(user => eligible.has(user.value));
  }, [options, userOptions]);
  const hasDuplicateCustomFieldMappings = Object.entries(customFieldMapping).some(([slug, mapping]) => {
    if (!Object.values(assetTypeMapping).includes(slug)) return false;
    const values = Object.values(mapping).filter(Boolean);
    return new Set(values).size !== values.length;
  });

  const handleSave = useCallback(async () => {
    if (!options) {
      return;
    }
    setIsSaving(true);
    setSaveError(null);
    setSaveSucceeded(false);
    try {
      await saveMigrationConfiguration(details.migrationJobId, {
        defaultClientId: defaultClientId || null,
        ...(hasTickets
          ? {
              tickets: {
                ...ticketDefaults,
                categoryMapping,
                boardId,
                statusMapping,
                priorityMapping,
                defaultRequesterClientId,
                defaultAssigneeId: defaultAssigneeId || null,
              },
            }
          : {}),
        ...(hasProducts ? { products: { serviceTypeId: productServiceTypeId || null } } : {}),
        ...(hasAssets
          ? {
              assets: {
                assetTypeMapping,
                ...(Object.keys(assetStatusMapping).length > 0 ? { statusMapping: assetStatusMapping } : {}),
                ...(Object.keys(assetVendorMapping).length > 0 ? { vendorMapping: assetVendorMapping } : {}),
                customFieldMapping: Object.fromEntries(
                  Object.entries(
                    seedCustomAssetFieldMappings(
                      assetTypeMapping,
                      customFieldMapping,
                      options.assetTypes,
                      options.packageAssetCustomFields,
                    ),
                  ).map(([slug, sourceMap]) => [
                    slug,
                    Object.fromEntries(Object.entries(sourceMap).filter(([, targetKey]) => targetKey)),
                  ]),
                ),
              },
            }
          : {}),
        ...(options.stagedEntityTypes.includes('time_entries') && Object.keys(technicianMapping).length
          ? { technicians: { userMapping: technicianMapping } }
          : {}),
        ...(hasCheckouts && Object.keys(checkoutUserMapping).length > 0
          ? { checkouts: { userMapping: checkoutUserMapping } }
          : {}),
      });
      setSaveSucceeded(true);
      await onSaved();
    } catch (error) {
      // Board validation returns space-separated message codes (BOARD_REQUIRED,
      // BOARD_STATUS_INVALID, ...); translate those up front since they are not
      // modeled by MigrationDisplayError's generic action-error lookup. Any other
      // message passes through unchanged and stays deferred for locale changes.
      const rawMessage = error instanceof Error ? error.message : undefined;
      setSaveError({
        error: rawMessage ? new Error(translateMigrationMessage(rawMessage, t)) : error,
        key: 'importExport.migration.configure.errors.save',
        defaultValue: 'Failed to save the configuration.',
      });
    } finally {
      setIsSaving(false);
    }
  }, [
    assetTypeMapping,
    assetStatusMapping,
    assetVendorMapping,
    technicianMapping,
    checkoutUserMapping,
    ticketDefaults,
    categoryMapping,
    customFieldMapping,
    boardId,
    defaultAssigneeId,
    defaultClientId,
    defaultRequesterClientId,
    details.migrationJobId,
    hasAssets,
    hasCheckouts,
    hasProducts,
    productServiceTypeId,
    hasTickets,
    onSaved,
    options,
    priorityMapping,
    statusMapping,
    t,
  ]);

  if (isLoading) {
    return (
      <div className="flex h-40 items-center justify-center">
        <Spinner size="md" />
      </div>
    );
  }

  if (loadError || !options) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{loadError ? migrationDisplayErrorMessage(loadError, t) : t('importExport.migration.configure.errors.optionsUnavailable', { defaultValue: 'Configuration options are unavailable.' })}</AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-sm font-semibold text-foreground">{t('importExport.migration.configure.title', { defaultValue: 'Configure the migration' })}</h3>
        <p className="text-sm text-muted-foreground">
          {t('importExport.migration.configure.description', { defaultValue: "Map the package's reference data to this tenant. Preflight verifies every mapping before anything can run." })}
        </p>
      </div>

      <MigrationExclusions entries={details.excludedRecordTypes} />

      {hasTickets && (
        <section className="space-y-4 rounded-md border border-border p-4">
          <h4 className="text-sm font-semibold text-foreground">{t('importExport.migration.configure.tickets.title', { defaultValue: 'Tickets' })}</h4>

          <div className="grid gap-4 md:grid-cols-3">
            <div className="space-y-2">
              <Label htmlFor="amp-config-board-select">
                {t('importExport.migration.configure.tickets.board', { defaultValue: 'Board' })} <span className="text-destructive">*</span>
              </Label>
              <CustomSelect
                id="amp-config-board-select"
                options={boardOptions}
                value={boardId}
                onValueChange={(value) => { if (value === boardId) return; setBoardId(value); setStatusMapping({}); setPriorityMapping({}); setCategoryMapping({}); setTicketDefaults({}); setBoardChanged(true); setSaveSucceeded(false); }}
                placeholder={t('importExport.migration.configure.tickets.boardPlaceholder', { defaultValue: 'Select a board' })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="amp-config-default-requester-select">
                {t('importExport.migration.configure.tickets.defaultRequester', { defaultValue: 'Default requester client' })} <span className="text-destructive">*</span>
              </Label>
              <ClientPicker
                id="amp-config-default-requester-select"
                selectedClientId={defaultRequesterClientId || null}
                onSelect={(clientId) => setDefaultRequesterClientId(clientId ?? '')}
                filterState={clientFilterState}
                onFilterStateChange={setClientFilterState}
                clientTypeFilter={clientTypeFilter}
                onClientTypeFilterChange={setClientTypeFilter}
                placeholder={t('importExport.migration.configure.clientPlaceholder', { defaultValue: 'Select a client' })}
                className="w-full"
              />
              <p className="text-xs text-muted-foreground">
                {t('importExport.migration.configure.tickets.defaultRequesterHelp', { defaultValue: "Used when a ticket's organization cannot be resolved." })}
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="amp-config-default-assignee-select">{t('importExport.migration.configure.tickets.defaultAssignee', { defaultValue: 'Default assignee' })}</Label>
              <CustomSelect
                id="amp-config-default-assignee-select"
                options={userOptions}
                value={defaultAssigneeId}
                onValueChange={setDefaultAssigneeId}
                placeholder={t('importExport.migration.configure.tickets.defaultAssigneePlaceholder', { defaultValue: 'Leave tickets unassigned' })}
                allowClear
              />
            </div>
          </div>

          {!boardId && <p className="text-sm" role="status">{t('importExport.migration.boardMapping.selectBoard')}</p>}
          {boardChanged && <p className="text-sm" role="status">{t('importExport.migration.boardMapping.reset')}</p>}
          <div className="grid gap-4 md:grid-cols-2">
            {(['defaultStatusId', 'defaultPriorityId'] as const).map((field) => <div key={field}>
              <Label htmlFor={`amp-config-${field}`}>{t(`importExport.migration.boardMapping.${field}`)}</Label>
              <CustomSelect id={`amp-config-${field}`} disabled={!boardId} allowClear value={ticketDefaults[field] ?? ''} options={field === 'defaultStatusId' ? statusOptions : priorityOptions} onValueChange={(value) => setTicketDefaults({ ...ticketDefaults, [field]: value || null })} />
            </div>)}
          </div>
          <MappingGrid disabled={!boardId}
            title={t('importExport.migration.configure.statusMapping.title', { defaultValue: 'Status mapping' })}
            description={t('importExport.migration.configure.statusMapping.description', { defaultValue: 'Every status name in the package must map to a ticket status in this tenant.' })}
            idPrefix="amp-config-status-mapping"
            sourceNames={options.packageStatusNames}
            targetOptions={statusOptions}
            mapping={statusMapping}
            onChange={setStatusMapping}
            emptyMessage={t('importExport.migration.configure.statusMapping.empty', { defaultValue: "The package's tickets carry no status names." })}
          />

          <MappingGrid disabled={!boardId}
            title={t('importExport.migration.configure.priorityMapping.title', { defaultValue: 'Priority mapping' })}
            description={t('importExport.migration.configure.priorityMapping.description', { defaultValue: 'Every priority name in the package must map to a priority in this tenant.' })}
            idPrefix="amp-config-priority-mapping"
            sourceNames={options.packagePriorityNames}
            targetOptions={priorityOptions}
            mapping={priorityMapping}
            onChange={setPriorityMapping}
            emptyMessage={t('importExport.migration.configure.priorityMapping.empty', { defaultValue: "The package's tickets carry no priority names." })}
          />
          <div className="space-y-2">
            <h5 className="text-sm font-medium">{t('importExport.migration.boardMapping.categories')}</h5>
            <p className="text-xs text-muted-foreground">{t('importExport.migration.boardMapping.categoryHint')}</p>
            {[null, ...(options.packageCategoryNames ?? [])].map((sourceName, index) => {
              const pair = sourceName === null ? { categoryId: ticketDefaults.defaultCategoryId, subcategoryId: ticketDefaults.defaultSubcategoryId } : categoryMapping[sourceName] ?? {};
              const update = (next: typeof pair) => sourceName === null
                ? setTicketDefaults({ ...ticketDefaults, defaultCategoryId: next.categoryId, defaultSubcategoryId: next.subcategoryId })
                : setCategoryMapping({ ...categoryMapping, [sourceName]: next });
              return <div key={sourceName ?? '__default'} className="grid gap-2 md:grid-cols-3">
                <span>{sourceName ?? t('importExport.migration.boardMapping.defaultCategory')}</span>
                <CustomSelect id={`amp-config-category-${index}`} disabled={!boardId} allowClear options={categoryOptions} value={pair.categoryId ?? ''} placeholder={t('importExport.migration.boardMapping.category')} onValueChange={(value) => update({ categoryId: value || null, subcategoryId: null })} />
                <CustomSelect id={`amp-config-subcategory-${index}`} disabled={!boardId || !pair.categoryId} allowClear options={subcategoryOptions(pair.categoryId)} value={pair.subcategoryId ?? ''} placeholder={t('importExport.migration.boardMapping.subcategory')} onValueChange={(value) => update({ ...pair, subcategoryId: value || null })} />
              </div>;
            })}
          </div>
        </section>
      )}

      {hasAssets && (
        <section className="space-y-4 rounded-md border border-border p-4">
          <h4 className="text-sm font-semibold text-foreground">{t('importExport.migration.configure.assets.title', { defaultValue: 'Assets' })}</h4>
          <MappingGrid
            title={t('importExport.migration.configure.assetTypeMapping.title', { defaultValue: 'Asset type mapping' })}
            description={t('importExport.migration.configure.assetTypeMapping.description', { defaultValue: 'Every asset type name in the package must map to an asset type in this tenant.' })}
            idPrefix="amp-config-asset-type-mapping"
            sourceNames={options.packageAssetTypeNames}
            targetOptions={assetTypeOptions}
            mapping={assetTypeMapping}
            onChange={(next) => {
              setAssetTypeMapping(next);
              setCustomFieldMapping((current) => seedCustomAssetFieldMappings(next, current, options.assetTypes, options.packageAssetCustomFields));
            }}
            allowClear
            emptyMessage={t('importExport.migration.configure.assetTypeMapping.empty', { defaultValue: "The package's assets carry no asset type names." })}
          />
          {[...new Set(Object.values(assetTypeMapping))].map((slug) => {
            const type = options.assetTypes.find((candidate) => candidate.slug === slug);
            if (!type || type.isBuiltin || type.fields.length === 0) return null;
            const sourceRows = options.packageAssetCustomFields.filter((field) => Object.entries(assetTypeMapping).some(([sourceType, targetSlug]) => targetSlug === slug && sourceType === field.assetTypeName));
            const sourceNames = [...new Set(sourceRows.map((field) => field.fieldName))];
            const mapping = customFieldMapping[slug] ?? {};
            const targets = type.fields.map((field) => ({ value: field.key, label: `${field.label} · ${migrationFieldKindLabel(field.kind, t)}${field.required ? ` · ${t('importExport.migration.customFields.required')}` : ''}` }));
            const duplicateTargets = Object.values(mapping).filter(Boolean).filter((key, index, values) => values.indexOf(key) !== index);
            const missingRequired = type.fields.filter((field) => field.required && !Object.values(mapping).includes(field.key));
            return <section key={slug} className="space-y-3 rounded-md border border-border p-4">
              <h5 className="text-sm font-semibold text-foreground">{t('importExport.migration.customFields.title', { name: type.name })}</h5>
              <MappingGrid
                title={t('importExport.migration.customFields.mapping')}
                description={t('importExport.migration.customFields.description')}
                idPrefix={`amp-config-asset-fields-${slug}`}
                sourceNames={sourceNames}
                targetOptions={targets}
                mapping={mapping}
                onChange={(next) => setCustomFieldMapping({ ...customFieldMapping, [slug]: next })}
                emptyMessage={t('importExport.migration.customFields.empty')}
                allowClear
                preserveClears
                detail={(sourceName) => {
                  const rows = sourceRows.filter((row) => row.fieldName === sourceName);
                  const samples = [...new Set(rows.map((row) => row.sampleValue).filter(Boolean))];
                  return t('importExport.migration.customFields.samples', { sample: samples.join(', ') || t('importExport.migration.customFields.noSample'), count: rows.reduce((count, row) => count + row.recordCount, 0) });
                }}
              />
              {missingRequired.length > 0 && <p className="text-xs text-muted-foreground">{t('importExport.migration.customFields.missingRequired', { fields: missingRequired.map((field) => field.label).join(', ') })}</p>}
              {duplicateTargets.length > 0 && <p className="text-xs text-destructive">{t('importExport.migration.customFields.duplicate')}</p>}
            </section>;
          })}
          {(options.packageAssetStatuses ?? []).length > 0 && (
            <MappingGrid
              title={t('importExport.migration.configure.assetStatusMapping.title', { defaultValue: 'Asset status mapping' })}
              description={t('importExport.migration.configure.assetStatusMapping.description', { defaultValue: 'Confirm how source status labels map to tenant asset statuses (pre-matched by label and kind).' })}
              idPrefix="amp-config-asset-status-mapping"
              sourceNames={(options.packageAssetStatuses ?? []).map((s) => s.name)}
              targetOptions={assetStatusOptions}
              mapping={assetStatusMapping}
              onChange={setAssetStatusMapping}
              allowClear
              emptyMessage={t('importExport.migration.configure.assetStatusMapping.empty', { defaultValue: 'No source status labels found.' })}
              detail={(sourceName) => {
                const entry = (options.packageAssetStatuses ?? []).find((s) => s.name === sourceName);
                return entry?.statusKind ? t('importExport.migration.configure.assetStatusMapping.kind', { defaultValue: 'Kind: {{kind}}', kind: entry.statusKind }) : '';
              }}
            />
          )}
          {(options.packageAssetVendorNames ?? []).length > 0 && (
            <MappingGrid
              title={t('importExport.migration.configure.assetVendorMapping.title', { defaultValue: 'Supplier to vendor mapping' })}
              description={t('importExport.migration.configure.assetVendorMapping.description', { defaultValue: 'Optionally map source suppliers to existing vendors. Leave blank to auto-match or create by supplier name.' })}
              idPrefix="amp-config-asset-vendor-mapping"
              sourceNames={options.packageAssetVendorNames ?? []}
              targetOptions={vendorOptions}
              mapping={assetVendorMapping}
              onChange={setAssetVendorMapping}
              allowClear
              emptyMessage={t('importExport.migration.configure.assetVendorMapping.empty', { defaultValue: 'No source suppliers found.' })}
            />
          )}
        </section>
      )}

      {options.stagedEntityTypes.includes('time_entries') && (
        <section className="space-y-4 rounded-md border border-border p-4">
          <MappingGrid
            title={t('importExport.migration.configure.technicians.title', { defaultValue: 'Time entry technicians' })}
            description={t('importExport.migration.configure.technicians.description', { defaultValue: 'Map each technician to an active MSP user. Unmapped entries are skipped. Imported time is never billable.' })}
            idPrefix="amp-config-technician-mapping"
            sourceNames={(options.packageTechnicians ?? []).map(user => user.key)}
            targetOptions={technicianOptions}
            mapping={technicianMapping}
            onChange={setTechnicianMapping}
            allowClear
            emptyMessage={t('importExport.migration.configure.technicians.empty', { defaultValue: 'No technicians to map.' })}
            detail={key => {
              const name = options.packageTechnicians?.find(user => user.key === key)?.name;
              return name && name !== key ? name : '';
            }}
          />
        </section>
      )}

      {hasCheckouts && (options.packageCheckoutUsers ?? []).length > 0 && (
        <section className="space-y-4 rounded-md border border-border p-4">
          <h4 className="text-sm font-semibold text-foreground">
            {t('importExport.migration.configure.checkouts.title', { defaultValue: 'Checkouts (MSP staff holders)' })}
          </h4>
          <MappingGrid
            title={t('importExport.migration.configure.checkouts.userMappingTitle', { defaultValue: 'MSP staff user mapping' })}
            description={t('importExport.migration.configure.checkouts.userMappingDescription', { defaultValue: 'Confirm which active MSP user holds each staff checkout (auto-matched by email when possible).' })}
            idPrefix="amp-config-checkout-user-mapping"
            sourceNames={(options.packageCheckoutUsers ?? []).map((u) => u.key)}
            targetOptions={userOptions}
            mapping={checkoutUserMapping}
            onChange={setCheckoutUserMapping}
            allowClear
            emptyMessage={t('importExport.migration.configure.checkouts.userMappingEmpty', { defaultValue: 'No MSP staff holders in staged checkouts.' })}
            detail={(sourceKey) => {
              const holder = (options.packageCheckoutUsers ?? []).find((u) => u.key === sourceKey);
              return holder?.name && holder.name !== sourceKey ? holder.name : '';
            }}
          />
        </section>
      )}

      {hasProducts && (
        <section className="space-y-4 rounded-md border border-border p-4">
          <h4 className="text-sm font-semibold text-foreground">
            {t('importExport.migration.configure.products.title', { defaultValue: 'Products' })}
          </h4>
          <div className="max-w-md space-y-2">
            <Label htmlFor="amp-config-product-service-type-select">
              {t('importExport.migration.configure.products.serviceType', { defaultValue: 'Service type for new products' })}
            </Label>
            <CustomSelect
              id="amp-config-product-service-type-select"
              options={(options?.serviceTypes ?? []).map((type) => ({ value: type.id, label: type.name }))}
              value={productServiceTypeId}
              onValueChange={setProductServiceTypeId}
              placeholder={t('importExport.migration.configure.products.serviceTypePlaceholder', { defaultValue: 'Select a service type' })}
            />
            <p className="text-xs text-muted-foreground">
              {t('importExport.migration.configure.products.serviceTypeHelp', { defaultValue: 'Products whose SKU already exists are matched and left unchanged; only new products are filed under this service type.' })}
            </p>
          </div>
        </section>
      )}

      {hasOrphanCandidates && (
        <section className="space-y-4 rounded-md border border-border p-4">
          <h4 className="text-sm font-semibold text-foreground">{t('importExport.migration.configure.general.title', { defaultValue: 'General' })}</h4>
          <div className="max-w-md space-y-2">
            <Label htmlFor="amp-config-default-client-select">{t('importExport.migration.configure.general.defaultClient', { defaultValue: 'Default client for orphaned records' })}</Label>
            <div className="flex items-center gap-2">
              <ClientPicker
                id="amp-config-default-client-select"
                selectedClientId={defaultClientId || null}
                onSelect={(clientId) => setDefaultClientId(clientId ?? '')}
                filterState={clientFilterState}
                onFilterStateChange={setClientFilterState}
                clientTypeFilter={clientTypeFilter}
                onClientTypeFilterChange={setClientTypeFilter}
                placeholder={t('importExport.migration.configure.clientPlaceholder', { defaultValue: 'Select a client' })}
                className="w-full"
              />
              {defaultClientId && (
                <Button
                  id="amp-config-default-client-clear"
                  variant="outline"
                  size="sm"
                  onClick={() => setDefaultClientId('')}
                >
                  {t('importExport.migration.configure.general.clearDefaultClient', { defaultValue: 'Clear' })}
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {t('importExport.migration.configure.general.defaultClientHelp', { defaultValue: 'Contacts and assets whose organization cannot be resolved are attached to this client.' })}
            </p>
          </div>
        </section>
      )}

      {saveError && (
        <Alert variant="destructive">
          <AlertDescription>{migrationDisplayErrorMessage(saveError, t)}</AlertDescription>
        </Alert>
      )}
      {saveSucceeded && !saveError && (
        <Alert>
          <AlertDescription>
            {t('importExport.migration.configure.saved', { defaultValue: 'Configuration saved. Run preflight to validate it against the staged records.' })}
          </AlertDescription>
        </Alert>
      )}

      <div className="flex justify-end">
        <Button id="amp-save-configuration-button" onClick={() => void handleSave()} disabled={isSaving || (hasTickets && !boardId) || hasDuplicateCustomFieldMappings}>
          {isSaving ? (
            <span className="flex items-center gap-2">
              <Spinner size="sm" />
              {t('importExport.migration.configure.saving', { defaultValue: 'Saving…' })}
            </span>
          ) : (
            t('importExport.migration.configure.save', { defaultValue: 'Save configuration' })
          )}
        </Button>
      </div>
    </div>
  );
};

const MappingGrid = ({
  title,
  description,
  idPrefix,
  sourceNames,
  targetOptions,
  mapping,
  onChange,
  emptyMessage,
  disabled = false,
  allowClear = false,
  preserveClears = false,
  detail,
}: {
  title: string;
  description: string;
  idPrefix: string;
  sourceNames: string[];
  targetOptions: Array<{ value: string; label: string }>;
  mapping: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  emptyMessage: string;
  disabled?: boolean;
  allowClear?: boolean;
  preserveClears?: boolean;
  detail?: (sourceName: string) => string;
}): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  return (
  <div className="space-y-2">
    <div>
      <h5 className="text-sm font-medium text-foreground">{title}</h5>
      <p className="text-xs text-muted-foreground">{description}</p>
    </div>
    {sourceNames.length === 0 ? (
      <p className="text-sm text-muted-foreground">{emptyMessage}</p>
    ) : (
      <div className="grid gap-2">
        {sourceNames.map((sourceName, index) => (
          <div
            key={sourceName}
            className="grid items-center gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
          >
            <span className="truncate text-sm text-foreground" title={sourceName}>
              {sourceName}
              {detail && <span className="block text-xs text-muted-foreground">{detail(sourceName)}</span>}
            </span>
            <CustomSelect
              id={`${idPrefix}-${index}-select`}
              disabled={disabled}
              options={targetOptions}
              value={Object.prototype.hasOwnProperty.call(mapping, sourceName) ? mapping[sourceName] : ''}
              placeholder={t('importExport.migration.configure.mappingPlaceholder', { defaultValue: 'Select a mapping' })}
              allowClear={allowClear}
              onValueChange={(value) => {
                const next = value
                  ? { ...mapping, [sourceName]: value }
                  : preserveClears
                    ? { ...mapping, [sourceName]: '' }
                    : Object.fromEntries(Object.entries(mapping).filter(([source]) => source !== sourceName));
                onChange(next);
              }}
            />
          </div>
        ))}
      </div>
    )}
  </div>
  );
};

export default MigrationConfigurePanel;

function normalizeName(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_-]+/g, '_');
}
