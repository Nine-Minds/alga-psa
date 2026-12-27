'use client';

import { useCatalogRateNotifier } from '@alga-psa/ui/lib/catalogRateNotifications';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Label } from '@alga-psa/ui/components/Label';
import { UnitOfMeasureInput } from '@alga-psa/ui/components/UnitOfMeasureInput';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  previewQboItemImport,
  executeQboItemImport,
} from '../../actions/qboItemImportActions';
import type {
  QboItemImportPreview,
  QboItemImportPreviewRow,
  QboItemImportResult,
} from '../../services/accountingSync/qboItemImportService';
import { getServiceTypesForSelection } from '../../actions/serviceActions';
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions';
import { labelForUnitCode } from '@alga-psa/core/unitOfMeasure';

/**
 * Optional wizard step: bulk import of QBO Products & Services into the
 * service catalog. Preview shows the exact per-row plan (incl. flags and
 * per-field diffs) before anything is written. Skippable — the wizard's
 * Next button is always available.
 */

type BillingMethod = 'fixed' | 'hourly' | 'usage';

const DEFAULT_IMPORT_UNIT = labelForUnitCode('C62');

type FormatNumber = ReturnType<typeof useFormatters>['formatNumber'];

function centsToDisplay(value: unknown, formatNumber: FormatNumber): string {
  if (typeof value !== 'number') return String(value ?? '—');
  return formatNumber(value / 100, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function RowFlags({ flags }: { flags: QboItemImportPreviewRow['flags'] }) {
  const { t } = useTranslation('msp/integrations');
  if (flags.length === 0) return null;
  // Keyed by the flag values the import service returns, which stay snake_case.
  const flagLabels: Record<string, string> = {
    inactive: t('integrations.qbo.itemImport.flags.inactive', { defaultValue: 'Inactive in QuickBooks' }),
    unmapped_tax: t('integrations.qbo.itemImport.flags.unmappedTax', { defaultValue: 'Tax code not mapped' }),
    sku_conflict: t('integrations.qbo.itemImport.flags.skuConflict', { defaultValue: 'SKU conflict' }),
    name_collision: t('integrations.qbo.itemImport.flags.nameCollision', { defaultValue: 'Name already mapped' }),
    category_skipped: t('integrations.qbo.itemImport.flags.categorySkipped', { defaultValue: 'Category (not imported)' }),
    shared_item_mapping: t('integrations.qbo.itemImport.flags.sharedItemMapping', { defaultValue: 'Shared by several services' }),
  };
  return (
    <span className="inline-flex flex-wrap gap-1">
      {flags.map((flag) => (
        <Badge key={flag} variant="secondary" className="text-xs">
          {flagLabels[flag] ?? flag}
        </Badge>
      ))}
    </span>
  );
}

function PreviewGroup({ title, rows }: { title: string; rows: QboItemImportPreviewRow[] }) {
  const { t } = useTranslation('msp/integrations');
  const { formatNumber } = useFormatters();
  if (rows.length === 0) return null;
  // Keyed by QBO_AUTHORITATIVE_FIELDS and by QuickBooks' own item types.
  const fieldLabels: Record<string, string> = {
    service_name: t('integrations.qbo.itemImport.fields.serviceName', { defaultValue: 'Name' }),
    default_rate: t('integrations.qbo.itemImport.fields.defaultRate', { defaultValue: 'Rate' }),
    sku: t('integrations.qbo.itemImport.fields.sku', { defaultValue: 'SKU' }),
    description: t('integrations.qbo.itemImport.fields.description', { defaultValue: 'Description' }),
    cost: t('integrations.qbo.itemImport.fields.cost', { defaultValue: 'Cost' }),
    is_active: t('integrations.qbo.itemImport.fields.isActive', { defaultValue: 'Active' }),
  };
  const typeLabels: Record<string, string> = {
    Service: t('integrations.qbo.itemImport.itemTypes.service', { defaultValue: 'Service' }),
    Inventory: t('integrations.qbo.itemImport.itemTypes.inventory', { defaultValue: 'Inventory' }),
    NonInventory: t('integrations.qbo.itemImport.itemTypes.nonInventory', { defaultValue: 'Non-inventory' }),
    Category: t('integrations.qbo.itemImport.itemTypes.category', { defaultValue: 'Category' }),
  };
  const formatChangeValue = (field: string, value: unknown): string => {
    if (value === null || value === undefined || value === '') return '—';
    if (field === 'default_rate' || field === 'cost') return centsToDisplay(value, formatNumber);
    if (value === true) return t('integrations.qbo.itemImport.values.yes', { defaultValue: 'Yes' });
    if (value === false) return t('integrations.qbo.itemImport.values.no', { defaultValue: 'No' });
    return String(value);
  };
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-foreground">
        {title} <span className="text-muted-foreground">({rows.length})</span>
      </p>
      <div className="rounded-md border divide-y">
        {rows.map((row) => (
          <div key={row.qboItemId} className="p-2 text-sm space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{row.qboName}</span>
              <span className="text-xs text-muted-foreground">{typeLabels[row.qboType] ?? row.qboType}</span>
              <RowFlags flags={row.flags} />
            </div>
            {row.qboFullyQualifiedName && row.qboFullyQualifiedName !== row.qboName && (
              <p className="text-xs text-muted-foreground">
                {t('integrations.qbo.itemImport.preview.qboName', {
                  name: row.qboFullyQualifiedName,
                  importedAs: row.fields?.service_name ?? row.qboName,
                  defaultValue: `QuickBooks name: ${row.qboFullyQualifiedName} (imported as “${row.fields?.service_name ?? row.qboName}”)`,
                })}
              </p>
            )}
            {row.reason && <p className="text-xs text-muted-foreground">{row.reason}</p>}
            {row.action === 'update' && row.fieldChanges && row.fieldChanges.length > 0 && (
              <ul className="text-xs text-muted-foreground list-disc pl-4">
                {row.fieldChanges.map((change) => (
                  <li key={change.field}>
                    {fieldLabels[change.field] ?? change.field}: {formatChangeValue(change.field, change.from)} →{' '}
                    {formatChangeValue(change.field, change.to)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export function QboItemImportStep() {
  const notifyRates = useCatalogRateNotifier();
  const { t } = useTranslation('msp/integrations');
  const [serviceTypes, setServiceTypes] = React.useState<Array<{ id: string; name: string }>>([]);
  const [serviceTypeId, setServiceTypeId] = React.useState('');
  const [serviceBillingMethod, setServiceBillingMethod] = React.useState<BillingMethod>('fixed');
  const [productBillingMethod, setProductBillingMethod] = React.useState<BillingMethod>('fixed');
  const [unitOfMeasure, setUnitOfMeasure] = React.useState(DEFAULT_IMPORT_UNIT);
  const [includeInactive, setIncludeInactive] = React.useState(true);

  const [previewing, setPreviewing] = React.useState(false);
  const [preview, setPreview] = React.useState<QboItemImportPreview | null>(null);
  const [previewError, setPreviewError] = React.useState<string | null>(null);

  const [executing, setExecuting] = React.useState(false);
  const [result, setResult] = React.useState<QboItemImportResult | null>(null);
  const [executeError, setExecuteError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const types = await getServiceTypesForSelection();
        if (!cancelled && Array.isArray(types)) {
          setServiceTypes(types);
        }
      } catch {
        // Preview surfaces a clearer error when a type is required but missing.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const billingMethodOptions = [
    { value: 'fixed', label: t('integrations.qbo.itemImport.billingMethods.fixed', { defaultValue: 'Fixed' }) },
    { value: 'hourly', label: t('integrations.qbo.itemImport.billingMethods.hourly', { defaultValue: 'Hourly' }) },
    { value: 'usage', label: t('integrations.qbo.itemImport.billingMethods.usage', { defaultValue: 'Usage' }) },
  ];

  const options = () => ({
    includeInactive,
    defaults: {
      serviceTypeId,
      serviceBillingMethod,
      productBillingMethod,
      unitOfMeasure: unitOfMeasure.trim() || DEFAULT_IMPORT_UNIT,
    },
  });

  const handlePreview = async () => {
    setPreviewing(true);
    setPreviewError(null);
    setPreview(null);
    setResult(null);
    setExecuteError(null);
    try {
      setPreview(await previewQboItemImport(options()));
    } catch (err) {
      setPreviewError(
        err instanceof Error
          ? err.message
          : t('integrations.qbo.itemImport.errors.previewFailed', { defaultValue: 'Failed to load the import preview.' })
      );
    } finally {
      setPreviewing(false);
    }
  };

  const handleExecute = async () => {
    setExecuting(true);
    setExecuteError(null);
    try {
      const imported = await executeQboItemImport(options());
      if (imported.created > 0 || imported.updated > 0) notifyRates();
      setResult(imported);
      setPreview(null);
    } catch (err) {
      setExecuteError(
        err instanceof Error
          ? err.message
          : t('integrations.qbo.itemImport.errors.executeFailed', { defaultValue: 'The import failed.' })
      );
    } finally {
      setExecuting(false);
    }
  };

  const rowsByAction = (action: QboItemImportPreviewRow['action']) =>
    preview?.rows.filter((row) => row.action === action) ?? [];

  return (
    <div id="qbo-item-import-step" className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t('integrations.qbo.itemImport.description', {
          defaultValue:
            'Import your QuickBooks products and services into the Alga service catalog for the connected QuickBooks company. QuickBooks stays the source of truth for names, rates, SKUs, descriptions, and costs; billing method, unit of measure, and service type are set here and owned by Alga afterwards. This step is optional — skip it with Next.',
        })}
      </p>

      {/* Defaults for created items */}
      <div className="rounded-lg border p-4 space-y-4 text-sm">
        <p className="font-medium text-foreground">
          {t('integrations.qbo.itemImport.defaults.title', { defaultValue: 'Defaults for imported items' })}
        </p>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="qbo-item-import-service-type">
              {t('integrations.qbo.itemImport.defaults.serviceType', { defaultValue: 'Service type (required)' })}
            </Label>
            <CustomSelect
              id="qbo-item-import-service-type"
              value={serviceTypeId}
              onValueChange={setServiceTypeId}
              placeholder={t('integrations.qbo.itemImport.defaults.serviceTypePlaceholder', {
                defaultValue: 'Select a service type…',
              })}
              options={serviceTypes.map((type) => ({ value: type.id, label: type.name }))}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="qbo-item-import-uom">
              {t('integrations.qbo.itemImport.defaults.unitOfMeasure', { defaultValue: 'Unit of measure' })}
            </Label>
            <UnitOfMeasureInput
              id="qbo-item-import-uom"
              value={unitOfMeasure}
              onChange={setUnitOfMeasure}
              loadCustomUnits={listTenantUnitsOfMeasure}
              registerCustomUnit={registerTenantUnitOfMeasure}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="qbo-item-import-service-billing">
              {t('integrations.qbo.itemImport.defaults.serviceBillingMethod', {
                defaultValue: 'Billing method for services',
              })}
            </Label>
            <CustomSelect
              id="qbo-item-import-service-billing"
              value={serviceBillingMethod}
              onValueChange={(value) => setServiceBillingMethod(value as BillingMethod)}
              options={billingMethodOptions}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="qbo-item-import-product-billing">
              {t('integrations.qbo.itemImport.defaults.productBillingMethod', {
                defaultValue: 'Billing method for products',
              })}
            </Label>
            <CustomSelect
              id="qbo-item-import-product-billing"
              value={productBillingMethod}
              onValueChange={(value) => setProductBillingMethod(value as BillingMethod)}
              options={billingMethodOptions}
            />
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Switch
            id="qbo-item-import-include-inactive"
            checked={includeInactive}
            onCheckedChange={setIncludeInactive}
          />
          <Label htmlFor="qbo-item-import-include-inactive">
            {t('integrations.qbo.itemImport.defaults.includeInactive', {
              defaultValue: 'Include inactive QuickBooks items (imported as inactive)',
            })}
          </Label>
        </div>

        <Button
          id="qbo-item-import-preview"
          type="button"
          disabled={previewing || !serviceTypeId}
          onClick={handlePreview}
        >
          {previewing
            ? t('integrations.qbo.itemImport.actions.previewing', { defaultValue: 'Loading preview…' })
            : t('integrations.qbo.itemImport.actions.preview', { defaultValue: 'Preview import' })}
        </Button>
        {!serviceTypeId && (
          <p className="text-xs text-muted-foreground">
            {t('integrations.qbo.itemImport.actions.previewRequiresServiceType', {
              defaultValue: 'Choose a service type to enable the preview.',
            })}
          </p>
        )}
      </div>

      {previewError && (
        <Alert variant="destructive" id="qbo-item-import-preview-error">
          <AlertDescription>{previewError}</AlertDescription>
        </Alert>
      )}

      {preview && (
        <div id="qbo-item-import-preview-panel" className="space-y-4">
          <p className="text-sm">
            {t('integrations.qbo.itemImport.preview.summary', {
              total: preview.totalQboItems,
              realm: preview.realm,
              create: preview.summary.create,
              update: preview.summary.update,
              link: preview.summary.link,
              skip: preview.summary.skip,
              defaultValue: `Found ${preview.totalQboItems} QuickBooks items for the connected company (realm ${preview.realm}): ${preview.summary.create} to create, ${preview.summary.update} to update, ${preview.summary.link} to link, ${preview.summary.skip} skipped. Nothing has been written yet.`,
            })}
          </p>

          <PreviewGroup
            title={t('integrations.qbo.itemImport.preview.groups.create', { defaultValue: 'Will create' })}
            rows={rowsByAction('create')}
          />
          <PreviewGroup
            title={t('integrations.qbo.itemImport.preview.groups.update', { defaultValue: 'Will update' })}
            rows={rowsByAction('update')}
          />
          <PreviewGroup
            title={t('integrations.qbo.itemImport.preview.groups.link', {
              defaultValue: 'Will link (already matching)',
            })}
            rows={rowsByAction('link')}
          />
          <PreviewGroup
            title={t('integrations.qbo.itemImport.preview.groups.skip', { defaultValue: 'Skipped' })}
            rows={rowsByAction('skip')}
          />

          <Button
            id="qbo-item-import-execute"
            type="button"
            disabled={executing || preview.summary.create + preview.summary.update + preview.summary.link === 0}
            onClick={handleExecute}
          >
            {executing
              ? t('integrations.qbo.itemImport.actions.executing', { defaultValue: 'Importing…' })
              : t('integrations.qbo.itemImport.actions.execute', { defaultValue: 'Run import' })}
          </Button>
        </div>
      )}

      {executeError && (
        <Alert variant="destructive" id="qbo-item-import-execute-error">
          <AlertDescription>{executeError}</AlertDescription>
        </Alert>
      )}

      {result && (
        <Alert id="qbo-item-import-result">
          <AlertDescription>
            {result.errors.length > 0
              ? t('integrations.qbo.itemImport.result.summaryWithErrors', {
                  created: result.created,
                  updated: result.updated,
                  linked: result.linked,
                  skipped: result.skipped,
                  failed: result.errors.length,
                  defaultValue: `Import complete: ${result.created} created, ${result.updated} updated, ${result.linked} linked, ${result.skipped} skipped, ${result.errors.length} failed.`,
                })
              : t('integrations.qbo.itemImport.result.summary', {
                  created: result.created,
                  updated: result.updated,
                  linked: result.linked,
                  skipped: result.skipped,
                  defaultValue: `Import complete: ${result.created} created, ${result.updated} updated, ${result.linked} linked, ${result.skipped} skipped.`,
                })}
            {result.errors.length > 0 && (
              <ul className="mt-2 list-disc pl-4 text-xs">
                {result.errors.map((error) => (
                  <li key={error.qboItemId}>
                    {error.qboName}: {error.message}
                  </li>
                ))}
              </ul>
            )}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
