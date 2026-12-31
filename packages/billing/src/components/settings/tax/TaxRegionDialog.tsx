'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import type { TFunction } from 'i18next';
import * as z from 'zod';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Label } from '@alga-psa/ui/components/Label';
import { Input } from '@alga-psa/ui/components/Input';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { ITaxRegion } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { createTaxRegion, updateTaxRegion } from '../../../actions/taxSettingsActions';

const buildCreateSchema = (t: TFunction) => z.object({
  region_code: z.string().min(1, t('tax.regions.validation.codeRequired', {
    defaultValue: 'Region code is required',
  })).max(10, t('tax.regions.validation.codeMax', { defaultValue: 'Region code max 10 chars' })),
  region_name: z.string().min(1, t('tax.regions.validation.nameRequired', {
    defaultValue: 'Region name is required',
  })).max(100, t('tax.regions.validation.nameMax', { defaultValue: 'Region name max 100 chars' })),
  is_active: z.boolean().optional(),
});

// On edit the code is immutable and displayed as-is, so it is not validated:
// existing codes (e.g. seeded DRAFT-<uuid> regions) may exceed the create-time cap.
const buildEditSchema = (t: TFunction) => buildCreateSchema(t).extend({
  region_code: z.string(),
});

type TaxRegionFormData = z.infer<ReturnType<typeof buildCreateSchema>>;

export interface TaxRegionDialogProps {
  isOpen: boolean;
  /** The region being edited, or null to create one. */
  region: ITaxRegion | null;
  onClose: () => void;
  /** Called after a successful create or update with the persisted region. */
  onSaved: (region: ITaxRegion) => void;
}

export function TaxRegionDialog({ isOpen, region, onClose, onSaved }: TaxRegionDialogProps) {
  const { t } = useTranslation('msp/billing-settings');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isEditing = region !== null;

  const schema = useMemo(() => (isEditing ? buildEditSchema(t) : buildCreateSchema(t)), [isEditing, t]);
  const form = useForm<TaxRegionFormData>({
    resolver: zodResolver(schema),
    defaultValues: { region_code: '', region_name: '', is_active: true },
  });

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    form.reset(region
      ? { region_code: region.region_code, region_name: region.region_name, is_active: region.is_active }
      : { region_code: '', region_name: '', is_active: true });
  }, [isOpen, region, form]);

  const onSubmit = async (data: TaxRegionFormData) => {
    setIsSubmitting(true);
    try {
      const result = region
        ? await updateTaxRegion(region.region_code, {
            region_name: data.region_name,
            is_active: data.is_active,
          })
        : await createTaxRegion({
            region_code: data.region_code,
            region_name: data.region_name,
            is_active: data.is_active,
          });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        handleError(result, getErrorMessage(result));
        return;
      }
      toast.success(region
        ? t('tax.regions.toast.updated', { defaultValue: 'Tax region updated successfully.' })
        : t('tax.regions.toast.created', { defaultValue: 'Tax region created successfully.' }));
      onSaved(result);
    } catch (error) {
      console.error('Failed to save tax region:', error);
      handleError(error, region
        ? t('tax.regions.errors.update', { defaultValue: 'Failed to update tax region.' })
        : t('tax.regions.errors.create', { defaultValue: 'Failed to create tax region.' }));
    } finally {
      setIsSubmitting(false);
    }
  };

  const { errors } = form.formState;

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={isEditing
        ? t('tax.regions.dialog.editTitle', { defaultValue: 'Edit tax region' })
        : t('tax.regions.dialog.addTitle', { defaultValue: 'Add new tax region' })}
      id="tax-region"
      className="max-w-md"
      footer={
        <FormActions
          id="tax-region-dialog"
          cancelId="tax-region-dialog-cancel-button"
          saveId="tax-region-dialog-save-button"
          mode={isEditing ? 'edit' : 'create'}
          isSaving={isSubmitting}
          onCancel={onClose}
          form="tax-region-form"
        />
      }
    >
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-field" id="tax-region-form">
        <div className="space-y-label">
          <Label htmlFor="tax-region-code-field">
            {t('tax.regions.fields.code.label', { defaultValue: 'Region code' })}
          </Label>
          <Input
            id="tax-region-code-field"
            placeholder={t('tax.regions.fields.code.placeholder', { defaultValue: 'e.g., CA, NY, VAT-UK' })}
            {...form.register('region_code')}
            disabled={isSubmitting || isEditing}
            readOnly={isEditing}
            aria-invalid={errors.region_code ? 'true' : 'false'}
          />
          {isEditing && (
            <p className="text-sm text-muted-foreground" id="tax-region-code-immutable-hint">
              {t('tax.regions.fields.code.immutableHint', {
                defaultValue: 'The region code identifies this region to tax rates, clients and locations, so it cannot be changed.',
              })}
            </p>
          )}
          {errors.region_code && (
            <p className="text-sm text-red-600" role="alert">{errors.region_code.message}</p>
          )}
        </div>

        <div className="space-y-label">
          <Label htmlFor="tax-region-name-field">
            {t('tax.regions.fields.name.label', { defaultValue: 'Region name' })}
          </Label>
          <Input
            id="tax-region-name-field"
            placeholder={t('tax.regions.fields.name.placeholder', {
              defaultValue: 'e.g., California, New York, United Kingdom VAT',
            })}
            {...form.register('region_name')}
            disabled={isSubmitting}
            aria-invalid={errors.region_name ? 'true' : 'false'}
          />
          {errors.region_name && (
            <p className="text-sm text-red-600" role="alert">{errors.region_name.message}</p>
          )}
        </div>

        <Controller
          name="is_active"
          control={form.control}
          render={({ field: { onChange, value, ref } }) => (
            <div className="flex items-center justify-between">
              <Label htmlFor="tax-region-active-field">
                {t('tax.regions.fields.active.label', { defaultValue: 'Active' })}
              </Label>
              <Switch
                id="tax-region-active-field"
                checked={value}
                onCheckedChange={onChange}
                disabled={isSubmitting}
                ref={ref}
              />
            </div>
          )}
        />
      </form>
    </Dialog>
  );
}
