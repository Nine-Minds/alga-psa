'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { toCalendarDateString } from '@alga-psa/core';
import type { AssetSoftwareDisplayItem, SoftwareCategory } from '@alga-psa/types';
import { localizedActionErrorText } from '../../actions/assetActionErrors';
import { calendarDateToLocalDate } from '../../lib/calendarDate';

/** Catalog category sentinel for "no category"; CustomSelect values are strings. */
const UNCATEGORIZED = '__none__';

export interface AssetSoftwareDialogValues {
  name: string;
  publisher: string | null;
  /** null clears the stored version. */
  version: string | null;
  /** null clears the stored install date. */
  install_date: string | null;
  /** Catalog field: only sent when it changed, and it applies tenant-wide. */
  category?: SoftwareCategory;
}

interface EditAssetSoftwareDialogProps {
  isOpen: boolean;
  /** 'add' takes a new title; 'edit' keeps the catalog identity fixed. */
  mode: 'add' | 'edit';
  entry?: Pick<AssetSoftwareDisplayItem, 'name' | 'publisher' | 'version' | 'install_date' | 'category'> | null;
  /** Set when the asset is linked to an RMM, which re-syncs this list. */
  rmmProvider?: string | null;
  onClose: () => void;
  onSubmit: (values: AssetSoftwareDialogValues) => Promise<void>;
}

/**
 * The calendar day of a stored install_date, as `<input type="date">` needs it.
 * A DATE column reaches the client as a Date (or an ISO string) whose midnight
 * may be encoded locally or in UTC; reading the matching calendar fields keeps
 * the written day instead of shifting it west of UTC.
 */
export function softwareInstallDateValue(value: string | Date | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const utcMidnight = date.getUTCHours() === 0 && date.getUTCMinutes() === 0
    && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
  const year = utcMidnight ? date.getUTCFullYear() : date.getFullYear();
  const month = (utcMidnight ? date.getUTCMonth() : date.getMonth()) + 1;
  const day = utcMidnight ? date.getUTCDate() : date.getDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Add a title to one device, or edit what that device records about a title it
 * already has. Name and publisher are the catalog identity, so editing leaves
 * them read-only: a different title is a remove plus an add, never a rename.
 */
export const EditAssetSoftwareDialog: React.FC<EditAssetSoftwareDialogProps> = ({
  isOpen,
  mode,
  entry,
  rmmProvider,
  onClose,
  onSubmit,
}) => {
  const { t } = useTranslation('msp/assets');
  const [name, setName] = useState('');
  const [publisher, setPublisher] = useState('');
  const [version, setVersion] = useState('');
  const [installDate, setInstallDate] = useState('');
  const [category, setCategory] = useState<string>(UNCATEGORIZED);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setName(mode === 'edit' ? entry?.name ?? '' : '');
    setPublisher(mode === 'edit' ? entry?.publisher ?? '' : '');
    setVersion(entry?.version ?? '');
    setInstallDate(softwareInstallDateValue(entry?.install_date ?? null));
    setCategory(entry?.category ?? UNCATEGORIZED);
    setError(null);
    setIsSubmitting(false);
  }, [isOpen, mode, entry]);

  const categoryOptions = useMemo(() => {
    const options = [
      { value: UNCATEGORIZED, label: t('softwareInventoryTab.dialog.categories.none', { defaultValue: 'Uncategorized' }) },
      { value: 'Browser', label: t('softwareInventoryTab.category.options.browser', { defaultValue: 'Browser' }) },
      { value: 'Productivity', label: t('softwareInventoryTab.category.options.productivity', { defaultValue: 'Productivity' }) },
      { value: 'Development', label: t('softwareInventoryTab.category.options.development', { defaultValue: 'Development' }) },
      { value: 'Security', label: t('softwareInventoryTab.category.options.security', { defaultValue: 'Security' }) },
      { value: 'Communication', label: t('softwareInventoryTab.dialog.categories.communication', { defaultValue: 'Communication' }) },
      { value: 'Creative', label: t('softwareInventoryTab.dialog.categories.creative', { defaultValue: 'Creative' }) },
      { value: 'Runtime', label: t('softwareInventoryTab.dialog.categories.runtime', { defaultValue: 'Runtime' }) },
      { value: 'Driver', label: t('softwareInventoryTab.dialog.categories.driver', { defaultValue: 'Driver' }) },
    ];
    // Catalog rows an RMM sync created carry a category of its own
    // ('application'), which is none of the above; offer it so the stored value
    // is visible instead of an empty select.
    const current = entry?.category;
    if (current && !options.some((option) => option.value === current)) {
      options.push({ value: current, label: current });
    }
    return options;
  }, [entry?.category, t]);

  const submit = async () => {
    // Only a new title needs a name here: an edit keeps the catalog identity it
    // was opened with, which the tab sends as the catalog id.
    const trimmedName = (mode === 'edit' ? entry?.name ?? '' : name).trim();
    if (mode === 'add' && !trimmedName) {
      setError(t('softwareInventoryTab.dialog.errors.nameRequired', { defaultValue: 'A software name is required.' }));
      return;
    }
    setIsSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        name: trimmedName,
        publisher: (mode === 'edit' ? entry?.publisher ?? '' : publisher).trim() || null,
        version: version.trim() || null,
        install_date: installDate.trim() || null,
        ...(mode === 'edit'
          ? { category: (category === UNCATEGORIZED ? null : category) as SoftwareCategory }
          : {}),
      });
    } catch (cause) {
      // Only a localized server sentence is shown verbatim; anything else would
      // put English (or driver prose) in a translated dialog.
      setError(localizedActionErrorText(cause)
        ?? t('softwareInventoryTab.dialog.errors.saveFailed', { defaultValue: 'Could not save this software entry.' }));
      setIsSubmitting(false);
      return;
    }
    setIsSubmitting(false);
  };

  const title = mode === 'add'
    ? t('softwareInventoryTab.dialog.addTitle', { defaultValue: 'Add software' })
    : t('softwareInventoryTab.dialog.editTitle', { defaultValue: 'Edit software' });

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      id="asset-software-edit-dialog"
      footer={
        <div className="flex justify-end gap-2">
          <Button id="asset-software-dialog-cancel" variant="secondary" onClick={onClose} disabled={isSubmitting}>
            {t('softwareInventoryTab.dialog.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button id="asset-software-dialog-save" onClick={submit} disabled={isSubmitting}>
            {t('softwareInventoryTab.dialog.save', { defaultValue: 'Save' })}
          </Button>
        </div>
      }
    >
      <DialogContent>
        <div className="space-y-4">
          {rmmProvider && (
            <p id="asset-software-rmm-notice" className="rounded-md bg-[rgb(var(--color-primary-50))] p-3 text-sm text-[rgb(var(--color-text-700))]">
              {t('softwareInventoryTab.rmmNotice', {
                defaultValue: "This device's software list is synced from its RMM. Manual changes may be replaced at the next sync.",
              })}
            </p>
          )}

          <div>
            {/* Read-only identity is text, not a field, so it carries no htmlFor. */}
            <Label {...(mode === 'edit' ? {} : { htmlFor: 'asset-software-dialog-name' })}>
              {t('softwareInventoryTab.table.name', { defaultValue: 'Name' })}
            </Label>
            {mode === 'edit' ? (
              <p id="asset-software-dialog-name" className="text-sm text-[rgb(var(--color-text-900))]">{entry?.name}</p>
            ) : (
              <Input
                id="asset-software-dialog-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={500}
              />
            )}
          </div>

          <div>
            <Label {...(mode === 'edit' ? {} : { htmlFor: 'asset-software-dialog-publisher' })}>
              {t('softwareInventoryTab.table.publisher', { defaultValue: 'Publisher' })}
            </Label>
            {mode === 'edit' ? (
              <p id="asset-software-dialog-publisher" className="text-sm text-[rgb(var(--color-text-900))]">
                {entry?.publisher || t('softwareInventoryTab.values.unknown', { defaultValue: 'Unknown' })}
              </p>
            ) : (
              <Input
                id="asset-software-dialog-publisher"
                value={publisher}
                onChange={(event) => setPublisher(event.target.value)}
                maxLength={255}
              />
            )}
          </div>

          {mode === 'edit' && (
            <p className="text-xs text-[rgb(var(--color-text-500))]">
              {t('softwareInventoryTab.dialog.identityLocked', {
                defaultValue: 'Name and publisher identify the software itself. To change them, remove this entry and add the correct title.',
              })}
            </p>
          )}

          <div>
            <Label htmlFor="asset-software-dialog-version">
              {t('softwareInventoryTab.table.version', { defaultValue: 'Version' })}
            </Label>
            <div className="flex items-center gap-2">
              <Input
                id="asset-software-dialog-version"
                value={version}
                onChange={(event) => setVersion(event.target.value)}
                maxLength={100}
              />
              <Button
                id="asset-software-dialog-clear-version"
                variant="outline"
                size="sm"
                onClick={() => setVersion('')}
                disabled={isSubmitting || version === ''}
              >
                {t('softwareInventoryTab.dialog.clear', { defaultValue: 'Clear' })}
              </Button>
            </div>
          </div>

          <div>
            <Label htmlFor="asset-software-dialog-install-date">
              {t('softwareInventoryTab.table.installDate', { defaultValue: 'Install Date' })}
            </Label>
            {/*
              The shared picker, as every other date field in this package has
              it. It speaks `Date`, so the stored day crosses as local midnight
              and is read back from local calendar parts, never shifting west of
              UTC; `clearable` is the clear affordance, so no button of its own.
            */}
            <DatePicker
              id="asset-software-dialog-install-date"
              label={t('softwareInventoryTab.table.installDate', { defaultValue: 'Install Date' })}
              placeholder={t('softwareInventoryTab.dialog.installDatePlaceholder', { defaultValue: 'Select a date' })}
              clearable
              disabled={isSubmitting}
              className="w-full"
              value={calendarDateToLocalDate(installDate)}
              onChange={(date) => setInstallDate(date ? toCalendarDateString(date) ?? '' : '')}
            />
          </div>

          <p className="text-xs text-[rgb(var(--color-text-500))]">
            {t('softwareInventoryTab.dialog.clearHint', {
              defaultValue: 'An empty field clears the stored value for this device.',
            })}
          </p>

          {mode === 'edit' && (
            <div>
              <Label htmlFor="asset-software-dialog-category">
                {t('softwareInventoryTab.dialog.categoryLabel', { defaultValue: 'Category' })}
              </Label>
              <CustomSelect
                id="asset-software-dialog-category"
                options={categoryOptions}
                value={category}
                onValueChange={setCategory}
                className="w-full"
              />
              <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
                {t('softwareInventoryTab.dialog.categoryTenantWide', {
                  defaultValue: 'Category belongs to the software itself: changing it applies to every device with this software.',
                })}
              </p>
            </div>
          )}

          {error && (
            <p id="asset-software-dialog-error" role="alert" className="text-sm text-[rgb(var(--badge-danger-text))]">
              {error}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
