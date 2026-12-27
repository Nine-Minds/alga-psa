'use client';

import React, { useState } from 'react';
import { Save } from 'lucide-react';
import { SALESBUILDR_INTERVAL_CHOICES, type SalesbuildrSettings } from '@alga-psa/ee-salesbuildr/lib/contracts';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import {
  SettingsField,
  SettingsRow,
  SettingsSection,
  SettingsSwitchField,
} from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  listSalesbuildrCategories,
  saveSalesbuildrSettingsAction,
  type SalesbuildrStatus,
} from '../../../../lib/actions/integrations/salesbuildrActions';

interface Props {
  status: SalesbuildrStatus;
  describeError: (result: { error: string; detail?: string }) => string;
  onSaved: () => Promise<void>;
}

export function SalesbuildrSyncSettings({ status, describeError, onSaved }: Props): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [draft, setDraft] = useState<SalesbuildrSettings>(status.settings!);
  const [categories, setCategories] = useState<Array<{ id: string; name: string }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const change = (patch: Partial<SalesbuildrSettings>) => { setSaved(false); setDraft((current) => ({ ...current, ...patch })); };
  const changeStock = (patch: Partial<SalesbuildrSettings['stock']>) => {
    setSaved(false);
    setDraft((current) => ({ ...current, stock: { ...current.stock, ...patch } }));
  };

  async function perform(work: () => Promise<{ error: string; detail?: string } | null>) {
    setBusy(true);
    setError(null);
    try {
      const failure = await work();
      if (failure) setError(describeError(failure));
    } catch {
      setError(t('integrations.salesbuildr.errors.internal'));
    } finally {
      setBusy(false);
    }
  }

  const loadCategories = () => perform(async () => {
    const result = await listSalesbuildrCategories();
    if (result.success === false) return result;
    setCategories(result.data.categories);
    return null;
  });

  const save = () => perform(async () => {
    const result = await saveSalesbuildrSettingsAction(draft);
    if (result.success === false) return result;
    setSaved(true);
    await onSaved();
    return null;
  });

  // Ids already chosen stay selectable before the category list is loaded.
  const chosen = [draft.defaultCategoryId, ...Object.values(draft.categoryMap)].filter((id): id is string => Boolean(id));
  const categoryOptions = categories?.map((category) => ({ value: category.id, label: category.name }))
    ?? [...new Set(chosen)].map((id) => ({ value: id, label: id }));
  const { stock } = draft;
  const allLocations = status.choices.locations;
  const isSelected = (id: string) => stock.locationIds === null || stock.locationIds.includes(id);
  const toggleLocation = (id: string, selected: boolean) => {
    const next = allLocations.map((location) => location.id).filter((other) => (other === id ? selected : isSelected(other)));
    changeStock({ locationIds: next.length === allLocations.length ? null : next });
  };

  return (
    <SettingsSection
      id="salesbuildr-settings-card"
      title={t('integrations.salesbuildr.settings.title')}
      description={t('integrations.salesbuildr.settings.description')}
    >
      {error && <Alert variant="destructive" id="salesbuildr-settings-error"><AlertDescription>{error}</AlertDescription></Alert>}
      {saved && <Alert variant="success" id="salesbuildr-settings-saved"><AlertDescription>{t('integrations.salesbuildr.settings.saved')}</AlertDescription></Alert>}

      <SettingsField label={t('integrations.salesbuildr.settings.interval')} htmlFor="salesbuildr-interval">
        <CustomSelect
          id="salesbuildr-interval"
          value={String(draft.intervalMinutes)}
          onValueChange={(value) => change({ intervalMinutes: Number(value) })}
          options={SALESBUILDR_INTERVAL_CHOICES.map((minutes) => ({
            value: String(minutes), label: t('integrations.salesbuildr.settings.intervalOption', { minutes }),
          }))}
        />
      </SettingsField>

      <SettingsField help={t('integrations.salesbuildr.settings.defaultCategoryHelp')}>
        <SettingsRow>
          <SettingsField label={t('integrations.salesbuildr.settings.defaultCategory')} htmlFor="salesbuildr-default-category">
            <CustomSelect
              id="salesbuildr-default-category"
              value={draft.defaultCategoryId ?? ''}
              onValueChange={(value) => change({ defaultCategoryId: value || null })}
              options={categoryOptions}
              placeholder={t('integrations.salesbuildr.settings.noCategory')}
              allowClear
            />
          </SettingsField>
          <Button id="salesbuildr-load-categories" variant="outline" disabled={busy} onClick={() => void loadCategories()}>
            {t('integrations.salesbuildr.settings.loadCategories')}
          </Button>
        </SettingsRow>
      </SettingsField>
      {status.choices.categories.map((category) => (
        <div key={category.id} className="grid grid-cols-1 items-center gap-2 sm:grid-cols-2">
          <Label htmlFor={`salesbuildr-category-${category.id}`}>{category.name}</Label>
          <CustomSelect
            id={`salesbuildr-category-${category.id}`}
            value={draft.categoryMap[category.id] ?? ''}
            onValueChange={(value) => {
              const { [category.id]: _previous, ...rest } = draft.categoryMap;
              change({ categoryMap: value ? { ...rest, [category.id]: value } : rest });
            }}
            options={categoryOptions}
            placeholder={t('integrations.salesbuildr.settings.useDefault')}
            allowClear
          />
        </div>
      ))}

      <SettingsSwitchField
        id="salesbuildr-include-services"
        checked={draft.includeServices}
        onCheckedChange={(includeServices) => change({ includeServices })}
        label={t('integrations.salesbuildr.settings.includeServices')}
        help={t('integrations.salesbuildr.settings.includeServicesHelp')}
      />

      {status.canSeeStock && (
        <div className="space-y-field">
          <SettingsSwitchField
            id="salesbuildr-stock-enabled"
            checked={stock.enabled}
            onCheckedChange={(enabled) => changeStock({ enabled })}
            label={t('integrations.salesbuildr.settings.stock')}
            help={t('integrations.salesbuildr.settings.stockHelp')}
          />
          {stock.enabled && (
            <div className="space-y-field pl-12">
              <SettingsField
                label={t('integrations.salesbuildr.settings.mode')}
                htmlFor="salesbuildr-stock-mode"
                help={stock.mode === 'per_location' ? t('integrations.salesbuildr.settings.locationIdsHelp') : undefined}
              >
                <CustomSelect
                  id="salesbuildr-stock-mode"
                  value={stock.mode}
                  onValueChange={(mode) => changeStock({ mode: mode as 'total' | 'per_location' })}
                  options={[
                    { value: 'total', label: t('integrations.salesbuildr.settings.modeTotal') },
                    { value: 'per_location', label: t('integrations.salesbuildr.settings.modePerLocation') },
                  ]}
                />
              </SettingsField>
              {allLocations.map((location) => (stock.mode === 'total' ? (
                <Checkbox
                  key={location.id}
                  id={`salesbuildr-location-${location.id}`}
                  label={location.name}
                  checked={isSelected(location.id)}
                  onChange={(event) => toggleLocation(location.id, event.target.checked)}
                />
              ) : (
                <div key={location.id} className="grid grid-cols-1 items-center gap-2 sm:grid-cols-2">
                  <Label htmlFor={`salesbuildr-location-id-${location.id}`}>{location.name}</Label>
                  <Input
                    id={`salesbuildr-location-id-${location.id}`}
                    value={stock.locationMap[location.id] ?? ''}
                    placeholder={t('integrations.salesbuildr.settings.locationIdPlaceholder')}
                    onChange={(event) => {
                      const { [location.id]: _previous, ...rest } = stock.locationMap;
                      changeStock({ locationMap: event.target.value ? { ...rest, [location.id]: event.target.value } : rest });
                    }}
                  />
                </div>
              )))}
            </div>
          )}
        </div>
      )}

      <SettingsRow>
        <Button id="salesbuildr-save-settings" disabled={busy} onClick={() => void save()}>
          <Save className="mr-2 h-4 w-4" />{t('integrations.salesbuildr.settings.save')}
        </Button>
      </SettingsRow>
    </SettingsSection>
  );
}
