'use client';

import React, { useState } from 'react';
import { Save } from 'lucide-react';
import { SALESBUILDR_INTERVAL_CHOICES, SALESBUILDR_OPEN_STAGES, type SalesbuildrSettings } from '@alga-psa/ee-salesbuildr/lib/contracts';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  listSalesbuildrCategories,
  listSalesbuildrStages,
  saveSalesbuildrSettingsAction,
  type SalesbuildrStatus,
} from '../../../../lib/actions/integrations/salesbuildrActions';
import { SalesbuildrFeatureUserNote } from './SalesbuildrFeatureUserNote';
import { SalesbuildrIntakeSettings } from './SalesbuildrIntakeSettings';

interface Props {
  status: SalesbuildrStatus;
  describeError: (result: { error: string; detail?: string }) => string;
  onSaved: () => Promise<void>;
}

export function SalesbuildrSyncSettings({ status, describeError, onSaved }: Props): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const { t: tOpportunity } = useTranslation('msp/opportunities');
  const [draft, setDraft] = useState<SalesbuildrSettings>(status.settings!);
  const [categories, setCategories] = useState<Array<{ id: string; name: string }> | null>(null);
  const [loadedStages, setLoadedStages] = useState<Array<{ id: string; name: string }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const change = (patch: Partial<SalesbuildrSettings>) => { setSaved(false); setDraft((current) => ({ ...current, ...patch })); };
  const changeStock = (patch: Partial<SalesbuildrSettings['stock']>) => {
    setSaved(false);
    setDraft((current) => ({ ...current, stock: { ...current.stock, ...patch } }));
  };

  const changeIntake = (patch: Partial<SalesbuildrSettings['intake']>) => {
    setSaved(false);
    setDraft((current) => ({ ...current, intake: { ...current.intake, ...patch } }));
  };
  const changeOpportunities = (patch: Partial<SalesbuildrSettings['opportunities']>) => {
    setSaved(false);
    setDraft((current) => ({ ...current, opportunities: { ...current.opportunities, ...patch } }));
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

  const loadStages = () => perform(async () => {
    const result = await listSalesbuildrStages();
    if (result.success === false) return result;
    setLoadedStages(result.data.stages);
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
  const { stock, intake, opportunities } = draft;
  const stages = new Map([
    ...Object.values(opportunities.stageMap).map((id) => [id, id] as const),
    ...(loadedStages ?? status.choices.stages).map(({ id, name }) => [id, name] as const),
  ]);
  const stageOptions = [...stages].map(([value, label]) => ({ value, label }));
  const allLocations = status.choices.locations;
  const isSelected = (id: string) => stock.locationIds === null || stock.locationIds.includes(id);
  const toggleLocation = (id: string, selected: boolean) => {
    const next = allLocations.map((location) => location.id).filter((other) => (other === id ? selected : isSelected(other)));
    changeStock({ locationIds: next.length === allLocations.length ? null : next });
  };

  return (
    <Card id="salesbuildr-settings-card">
      <CardHeader>
        <CardTitle>{t('integrations.salesbuildr.settings.title')}</CardTitle>
        <CardDescription>{t('integrations.salesbuildr.settings.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {error && <Alert variant="destructive" id="salesbuildr-settings-error"><AlertDescription>{error}</AlertDescription></Alert>}
        {saved && <Alert variant="success" id="salesbuildr-settings-saved"><AlertDescription>{t('integrations.salesbuildr.settings.saved')}</AlertDescription></Alert>}

        <div className="max-w-xs space-y-1">
          <Label htmlFor="salesbuildr-interval">{t('integrations.salesbuildr.settings.interval')}</Label>
          <CustomSelect
            id="salesbuildr-interval"
            value={String(draft.intervalMinutes)}
            onValueChange={(value) => change({ intervalMinutes: Number(value) })}
            options={SALESBUILDR_INTERVAL_CHOICES.map((minutes) => ({
              value: String(minutes), label: t('integrations.salesbuildr.settings.intervalOption', { minutes }),
            }))}
          />
        </div>

        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[260px] space-y-1">
              <Label htmlFor="salesbuildr-default-category">{t('integrations.salesbuildr.settings.defaultCategory')}</Label>
              <CustomSelect
                id="salesbuildr-default-category"
                value={draft.defaultCategoryId ?? ''}
                onValueChange={(value) => change({ defaultCategoryId: value || null })}
                options={categoryOptions}
                placeholder={t('integrations.salesbuildr.settings.noCategory')}
                allowClear
              />
            </div>
            <Button id="salesbuildr-load-categories" variant="outline" disabled={busy} onClick={() => void loadCategories()}>
              {t('integrations.salesbuildr.settings.loadCategories')}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.defaultCategoryHelp')}</p>
          {status.choices.categories.map((category) => (
            <div key={category.id} className="grid max-w-2xl items-center gap-3 md:grid-cols-2">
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
        </div>

        <div className="flex items-start gap-3">
          <Switch id="salesbuildr-include-services" checked={draft.includeServices} onCheckedChange={(includeServices) => change({ includeServices })} />
          <div>
            <Label htmlFor="salesbuildr-include-services">{t('integrations.salesbuildr.settings.includeServices')}</Label>
            <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.includeServicesHelp')}</p>
          </div>
        </div>

        {status.canSeeStock && (
          <div className="space-y-3">
            <div className="flex items-start gap-3">
              <Switch id="salesbuildr-stock-enabled" checked={stock.enabled} onCheckedChange={(enabled) => changeStock({ enabled })} />
              <div>
                <Label htmlFor="salesbuildr-stock-enabled">{t('integrations.salesbuildr.settings.stock')}</Label>
                <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.stockHelp')}</p>
              </div>
            </div>
            {stock.enabled && (
              <div className="space-y-3 pl-12">
                <CustomSelect
                  id="salesbuildr-stock-mode"
                  label={t('integrations.salesbuildr.settings.mode')}
                  className="max-w-md"
                  value={stock.mode}
                  onValueChange={(mode) => changeStock({ mode: mode as 'total' | 'per_location' })}
                  options={[
                    { value: 'total', label: t('integrations.salesbuildr.settings.modeTotal') },
                    { value: 'per_location', label: t('integrations.salesbuildr.settings.modePerLocation') },
                  ]}
                />
                {stock.mode === 'per_location' && (
                  <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.locationIdsHelp')}</p>
                )}
                {allLocations.map((location) => (stock.mode === 'total' ? (
                  <Checkbox
                    key={location.id}
                    id={`salesbuildr-location-${location.id}`}
                    label={location.name}
                    checked={isSelected(location.id)}
                    onChange={(event) => toggleLocation(location.id, event.target.checked)}
                  />
                ) : (
                  <div key={location.id} className="grid max-w-2xl items-center gap-3 md:grid-cols-2">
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

        <SalesbuildrIntakeSettings intake={intake} status={status} opportunitiesSynced={opportunities.enabled} onChange={changeIntake} />

        {status.canSeeOpportunities && (
          <div className="space-y-3">
            <div className="flex items-start gap-3">
              <Switch id="salesbuildr-opportunities-enabled" checked={opportunities.enabled} onCheckedChange={(enabled) => changeOpportunities({ enabled })} />
              <div>
                <Label htmlFor="salesbuildr-opportunities-enabled">{t('integrations.salesbuildr.settings.opportunities.enabled')}</Label>
                <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.opportunities.enabledHelp')}</p>
                <p id="salesbuildr-opportunities-conflict-hint" className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.opportunities.conflictHint')}</p>
              </div>
            </div>
            {opportunities.enabled && (
              <div className="space-y-3 pl-12">
                <SalesbuildrFeatureUserNote id="salesbuildr-opportunities-user" user={status.users.opportunities} />
                <Checkbox
                  id="salesbuildr-opportunities-create"
                  label={t('integrations.salesbuildr.settings.opportunities.create')}
                  checked={opportunities.createInAlgaPsa}
                  onChange={(event) => changeOpportunities({ createInAlgaPsa: event.target.checked })}
                />
                <div className="flex flex-wrap items-center gap-3">
                  <p className="text-sm font-medium">{t('integrations.salesbuildr.settings.opportunities.stages')}</p>
                  <Button id="salesbuildr-load-stages" variant="outline" size="sm" disabled={busy} onClick={() => void loadStages()}>
                    {t('integrations.salesbuildr.settings.opportunities.loadStages')}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.opportunities.stagesHelp')}</p>
                {loadedStages?.length === 0 && (
                  <p id="salesbuildr-no-stages" className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.opportunities.noStages')}</p>
                )}
                {SALESBUILDR_OPEN_STAGES.map((stage) => (
                  <div key={stage} className="grid max-w-2xl items-center gap-3 md:grid-cols-2">
                    <Label htmlFor={`salesbuildr-stage-${stage}`}>{tOpportunity(`opportunities.stage.${stage}`)}</Label>
                    <CustomSelect
                      id={`salesbuildr-stage-${stage}`}
                      value={opportunities.stageMap[stage] ?? ''}
                      onValueChange={(value) => {
                        const { [stage]: _previous, ...rest } = opportunities.stageMap;
                        changeOpportunities({ stageMap: value ? { ...rest, [stage]: value } : rest });
                      }}
                      options={stageOptions}
                      placeholder={t('integrations.salesbuildr.settings.opportunities.stageNotSynced')}
                      allowClear
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <Button id="salesbuildr-save-settings" disabled={busy} onClick={() => void save()}>
          <Save className="mr-2 h-4 w-4" />{t('integrations.salesbuildr.settings.save')}
        </Button>
      </CardContent>
    </Card>
  );
}
