'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from 'react-i18next';
import { Card } from '@alga-psa/ui/components/Card';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Trash2 } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { toMinorUnits } from '@alga-psa/core';
import type { IProjectPhase, IProjectPhaseRateOverride } from '@alga-psa/types';
import {
  upsertPhaseRateOverride,
  deletePhaseRateOverride,
} from '../../actions/projectBillingConfigActions';
import { getServices } from '../../actions/serviceActions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useCurrencyFormat } from '@alga-psa/ui/lib';

type OverrideView = IProjectPhaseRateOverride & {
  phase_name: string;
  service_name: string | null;
  override_service_name: string | null;
};

interface PhaseRateOverridesEditorProps {
  overrides: OverrideView[];
  phases: IProjectPhase[];
  currency: string | null;
  canManage: boolean;
  onChanged: () => void;
}

const ALL_SERVICES = '__all__';
const NO_REMAP = '__none__';

/**
 * F123 — per-phase T&M rate overrides: optionally scope to one service, set a
 * replacement rate, and/or re-map to a different catalog service. At least one of
 * rate or re-map is required (enforced server-side).
 */
export default function PhaseRateOverridesEditor({
  overrides,
  phases,
  currency,
  canManage,
  onChanged,
}: PhaseRateOverridesEditorProps) {
  const { t, i18n } = useTranslation(['features/projects', 'common']);
  const { currencyCode, money } = useCurrencyFormat();
  const resolvedCurrency = currency ?? currencyCode;
  const [services, setServices] = useState<{ value: string; label: string }[]>([]);
  const [adding, setAdding] = useState(false);
  const [phaseId, setPhaseId] = useState('');
  const [serviceId, setServiceId] = useState(ALL_SERVICES);
  const [rateText, setRateText] = useState('');
  const [remapServiceId, setRemapServiceId] = useState(NO_REMAP);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getServices(1, 999)
      .then((res) => {
        if (cancelled) return;
        if (!('services' in res)) {
          setServices([]);
          return;
        }
        setServices(res.services.map((s) => ({ value: s.service_id, label: s.service_name })));
      })
      .catch(() => { if (!cancelled) setServices([]); });
    return () => { cancelled = true; };
  }, []);

  const phaseOptions = useMemo(
    () => phases.map((phase) => ({ value: phase.phase_id, label: phase.phase_name })),
    [phases],
  );

  const resetForm = () => {
    setPhaseId('');
    setServiceId(ALL_SERVICES);
    setRateText('');
    setRemapServiceId(NO_REMAP);
    setAdding(false);
  };

  const handleAdd = async () => {
    if (!phaseId) {
      toast.error(t('billing.overrides.errorPhase', 'Select a phase'));
      return;
    }
    let rate: number | null = null;
    if (rateText.trim() !== '') {
      const major = Number(rateText);
      if (!Number.isFinite(major) || major < 0) {
        toast.error(t('billing.overrides.errorRate', 'Enter a valid rate'));
        return;
      }
      rate = toMinorUnits(major, i18n.language, resolvedCurrency);
    }
    const remap = remapServiceId === NO_REMAP ? null : remapServiceId;
    if (rate == null && remap == null) {
      toast.error(t('billing.overrides.errorRequirement', 'Set a rate or a replacement service'));
      return;
    }

    setSaving(true);
    try {
      const result = await upsertPhaseRateOverride({
        phase_id: phaseId,
        service_id: serviceId === ALL_SERVICES ? null : serviceId,
        rate,
        override_service_id: remap,
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('billing.overrides.saved', 'Rate override saved'));
      resetForm();
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const result = await deletePhaseRateOverride(id);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('billing.overrides.deleted', 'Rate override removed'));
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <Card id="project-billing-overrides" className="p-card">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-bold text-[rgb(var(--color-text-900))]">{t('billing.overrides.title', 'Phase rate overrides')}</h3>
          <p className="mt-title text-xs text-[rgb(var(--color-text-500))]">
            {t('billing.overrides.hint', 'Override billing rates or re-map services for specific phases.')}
          </p>
        </div>
        {canManage && !adding && (
          <CreateButton id="billing-override-add" variant="outline" size="xs" onClick={() => setAdding(true)} label={t('billing.overrides.add', 'Add override')} />
        )}
      </div>

      <div className="mt-block divide-y divide-[rgb(var(--color-border-100))]">
        {overrides.length === 0 && !adding && (
          <p className="py-list-row text-sm text-[rgb(var(--color-text-500))]">{t('billing.overrides.empty', 'No rate overrides.')}</p>
        )}
        {overrides.map((override) => (
          <div key={override.rate_override_id} className="flex items-center justify-between gap-toolbar py-list-row text-[13px]">
            <div className="min-w-0">
              <div className="font-medium text-[rgb(var(--color-text-900))]">{override.phase_name}</div>
              <div className="text-[11.5px] text-[rgb(var(--color-text-500))]">
                {override.service_name ?? t('billing.overrides.allServices', 'All services')}
                {override.rate != null && ` · ${money(override.rate, currency ?? undefined)}/h`}
                {override.override_service_name && ` · → ${override.override_service_name}`}
              </div>
            </div>
            {canManage && (
              <Button
                id={`billing-override-delete-${override.rate_override_id}`}
                onClick={() => handleDelete(override.rate_override_id)}
                variant="ghost"
                size="icon-xs"
                className="text-red-500"
                title={t('common:actions.delete', 'Delete')}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        ))}
      </div>

      {adding && canManage && (
        <div className="mt-field rounded-md border border-[rgb(var(--color-border-200))] p-tile">
          <div className="grid grid-cols-2 gap-field">
            <div>
              <Label htmlFor="billing-override-phase">{t('billing.overrides.phase', 'Phase')}</Label>
              <CustomSelect
                id="billing-override-phase"
                value={phaseId}
                onValueChange={setPhaseId}
                options={phaseOptions}
                placeholder={t('billing.overrides.phasePlaceholder', 'Select a phase')}
              />
            </div>
            <div>
              <Label htmlFor="billing-override-service">{t('billing.overrides.service', 'Service filter')}</Label>
              <CustomSelect
                id="billing-override-service"
                value={serviceId}
                onValueChange={setServiceId}
                options={[{ value: ALL_SERVICES, label: t('billing.overrides.allServices', 'All services') }, ...services]}
              />
            </div>
            <div>
              <Label htmlFor="billing-override-rate">
                {t('billing.overrides.rate', 'Rate ({{currency}}/h)', { currency: resolvedCurrency })}
              </Label>
              <CurrencyInput
                id="billing-override-rate"
                placeholder={t('billing.overrides.ratePlaceholder', 'Leave blank to keep')}
                currencyCode={resolvedCurrency}
                min={0}
                value={textToNumber(rateText)}
                onChange={(rate) => setRateText(numberToText(rate))}
              />
            </div>
            <div>
              <Label htmlFor="billing-override-remap">{t('billing.overrides.remap', 'Re-map to service')}</Label>
              <CustomSelect
                id="billing-override-remap"
                value={remapServiceId}
                onValueChange={setRemapServiceId}
                options={[{ value: NO_REMAP, label: t('billing.overrides.noRemap', 'No re-map') }, ...services]}
              />
            </div>
          </div>
          <FormActions
            id="billing-override"
            mode="create"
            isSaving={saving}
            onCancel={resetForm}
            onSave={handleAdd}
            size="sm"
            className="mt-block"
          />
        </div>
      )}
    </Card>
  );
}
