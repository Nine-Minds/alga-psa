'use client';

import React, { useState } from 'react';
import toast from 'react-hot-toast';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  handleError,
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  applyCatalogTaxRateBackfill,
  previewCatalogTaxRateBackfill,
  type CatalogTaxRateBackfillPreview,
} from '../../../actions/taxSettingsActions';

export function CatalogTaxRateBackfill() {
  const { t } = useTranslation('msp/billing-settings');
  const [isOpen, setIsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<CatalogTaxRateBackfillPreview | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());

  const loadPreview = async () => {
    setIsLoading(true);
    setError(null);
    // Clear any previous preview/selection up front so a failed reload cannot
    // leave stale, hidden selections submittable.
    setPreview(null);
    setExcluded(new Set());
    try {
      const result = await previewCatalogTaxRateBackfill();
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
        return;
      }
      if (isActionMessageError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      setPreview(result);
      setExcluded(new Set());
    } catch (err) {
      handleError(err, t('tax.backfill.errors.preview', { defaultValue: 'Failed to preview catalog items.' }));
    } finally {
      setIsLoading(false);
    }
  };

  const open = async () => {
    setIsOpen(true);
    await loadPreview();
  };

  const eligibleIds = preview
    ? preview.items.filter((item) => !excluded.has(item.service_id)).map((item) => item.service_id)
    : [];

  const toggle = (serviceId: string) => {
    setExcluded((current) => {
      const next = new Set(current);
      if (next.has(serviceId)) next.delete(serviceId);
      else next.add(serviceId);
      return next;
    });
  };

  const handleApply = async () => {
    if (isLoading || isApplying || error || !preview || eligibleIds.length === 0) return;
    setIsApplying(true);
    setError(null);
    try {
      const result = await applyCatalogTaxRateBackfill(eligibleIds, preview.default_tax_rate_id);
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
        return;
      }
      if (isActionMessageError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      toast.success(
        t('tax.backfill.toast.applied', {
          defaultValue: 'Default tax rate applied to selected items.',
        }),
      );
      await loadPreview();
    } catch (err) {
      handleError(err, t('tax.backfill.errors.apply', { defaultValue: 'Failed to apply the default tax rate.' }));
    } finally {
      setIsApplying(false);
    }
  };

  const targetLabel = preview?.default_tax_rate
    ? `${preview.default_tax_rate.description || preview.default_tax_rate.region_code} — ${Number(
        preview.default_tax_rate.tax_percentage,
      ).toFixed(2)}%`
    : '';

  return (
    <>
      <SettingsSection
        id="catalog-tax-rate-backfill-card"
        title={t('tax.backfill.title', { defaultValue: 'Apply default to existing catalog items' })}
        description={t('tax.backfill.description', {
          defaultValue: 'Preview products and services that currently have no tax rate.',
        })}
      >
        <SettingsRow>
          <Button id="preview-catalog-tax-backfill-button" variant="outline" onClick={open}>
            {t('tax.backfill.actions.preview', { defaultValue: 'Preview existing items' })}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <Dialog
        isOpen={isOpen}
        onClose={() => setIsOpen(false)}
        title={t('tax.backfill.dialog.title', { defaultValue: 'Apply default tax rate' })}
        footer={
          error || preview?.items.length === 0 ? undefined : (
            <FormActions
              id="catalog-tax-rate-backfill"
              cancelId="cancel-catalog-tax-backfill-button"
              saveId="apply-catalog-tax-backfill-button"
              mode="create"
              saveLabel={t('tax.backfill.actions.apply', { defaultValue: 'Apply selected' })}
              isSaving={isApplying}
              onCancel={() => setIsOpen(false)}
              form="catalog-tax-rate-backfill-form"
            />
          )
        }
      >
        <Form id="catalog-tax-rate-backfill-form" onSubmit={() => void handleApply()}>
          {isLoading ? (
            <div className="p-empty text-center text-muted-foreground">
              {t('tax.backfill.loading', { defaultValue: 'Loading preview...' })}
            </div>
          ) : error ? (
            <Alert variant="destructive" showIcon>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : preview && preview.items.length === 0 ? (
            <Alert variant="info" showIcon>
              <AlertDescription>
                {t('tax.backfill.empty', {
                  defaultValue: 'No eligible products or services found.',
                })}
              </AlertDescription>
            </Alert>
          ) : preview ? (
            <>
              <Alert variant="warning" showIcon>
                <AlertDescription>
                  {t('tax.backfill.warning', {
                    defaultValue:
                      'This changes future billing taxability and does not rewrite issued invoices.',
                  })}
                </AlertDescription>
              </Alert>
              <p className="text-sm">
                {t('tax.backfill.target', {
                  defaultValue: 'Target rate: {{rate}}',
                  rate: targetLabel,
                })}
              </p>
              <FormField
                label={t('tax.backfill.count', {
                  defaultValue: '{{count}} eligible item(s)',
                  count: eligibleIds.length,
                })}
                error={eligibleIds.length > 0 ? null : t('common:form.missing.selectItem', { defaultValue: 'Select at least one item.' })}
              >
                <div className="max-h-[45vh] space-y-head overflow-y-auto rounded border border-[rgb(var(--color-border-200))] p-tile">
                  {preview.items.map((item) => (
                    <FormField
                      key={item.service_id}
                      layout="inline"
                      label={`${item.service_name} (${item.item_kind})`}
                    >
                      <Checkbox
                        id={`catalog-tax-backfill-${item.service_id}`}
                        checked={!excluded.has(item.service_id)}
                        onChange={() => toggle(item.service_id)}
                      />
                    </FormField>
                  ))}
                </div>
              </FormField>
            </>
          ) : null}
        </Form>
      </Dialog>
    </>
  );
}

export default CatalogTaxRateBackfill;
