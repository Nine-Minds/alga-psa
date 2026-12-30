'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import type { TFunction } from 'i18next';
import { Archive, RefreshCw } from 'lucide-react';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { toggleFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { SwitchWithLabel } from '@alga-psa/ui/components/SwitchWithLabel';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  archivePricingPolicyAction,
  createPricingPolicyAction,
  createPricingPolicyVersionAction,
  listPricingPoliciesWithVersionsAction,
  type MarketplacePricingPolicyWithVersions,
} from '../../lib/actions/marketplace/marketplaceCatalogActions';
import type {
  MarketplaceCostSourceKind,
  MarketplacePricingMode,
  MarketplaceRepricingTiming,
} from '../../lib/integrations/marketplace';
import {
  formatDecimalMoney,
  formatIsoDateShort,
  formatRatePercent,
  percentInputToRateDecimal,
} from './marketplaceFormatting';

const COST_AUTHORITY_NONE = '__none__';

// Stored codes stay untouched; an unknown code is shown as it is.
function costAuthorityLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'provider_api':
      return t('marketplace.policies.authority.providerApi', { defaultValue: 'Provider API' });
    case 'csv_import':
      return t('marketplace.policies.authority.csvImport', { defaultValue: 'CSV / XLSX import' });
    case 'statement':
      return t('marketplace.policies.authority.statement', { defaultValue: 'Billing statement' });
    case 'manual':
      return t('marketplace.policies.authority.manual', { defaultValue: 'Manual cost' });
    default:
      return value;
  }
}

function policyStatusLabel(t: TFunction, value: string): string {
  switch (value) {
    case 'active':
      return t('marketplace.policies.status.active', { defaultValue: 'Active' });
    case 'archived':
      return t('marketplace.policies.status.archived', { defaultValue: 'Archived' });
    default:
      return value;
  }
}

interface PolicyDraft {
  displayName: string;
  description: string;
  pricingMode: MarketplacePricingMode;
  ratePercent: string;
  fixedAmount: number | undefined;
  currencyCode: string;
  unitOfMeasure: string;
  costAuthorityPolicy: string;
  repricingTiming: MarketplaceRepricingTiming;
  autoApply: boolean;
  effectiveStart: string;
}

const isReturnedError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

export default function MarketplacePricingPoliciesPanel(): React.JSX.Element {
  const { t } = useTranslation('msp/billing-settings');
  const format = useCurrencyFormat();
  const [policies, setPolicies] = useState<MarketplacePricingPolicyWithVersions[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const list = useListController({
    id: 'marketplace-policies',
    filters: [
      toggleFilter({
        key: 'includeArchived',
        name: t('marketplace.policies.showArchived', { defaultValue: 'Show archived policies' }),
      }),
    ],
    address: { prefix: 'pricing.' },
    rows: policies,
    // The server already left the archived ones out.
    match: () => true,
  });
  const { includeArchived } = list.query.values;
  const [saving, setSaving] = useState(false);

  const [dialogMode, setDialogMode] = useState<'create' | 'version' | null>(null);
  const [versionTarget, setVersionTarget] = useState<MarketplacePricingPolicyWithVersions | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<MarketplacePricingPolicyWithVersions | null>(null);

  const emptyDraft = useCallback(
    (): PolicyDraft => ({
      displayName: '',
      description: '',
      pricingMode: 'markup',
      ratePercent: '20',
      fixedAmount: undefined,
      currencyCode: format.currencyCode,
      unitOfMeasure: '',
      costAuthorityPolicy: COST_AUTHORITY_NONE,
      repricingTiming: 'next_service_period_boundary',
      autoApply: false,
      effectiveStart: new Date().toISOString().slice(0, 10),
    }),
    [format.currencyCode]
  );

  const [draft, setDraft] = useState<PolicyDraft>(() => emptyDraft());
  const [validationError, setValidationError] = useState<string | null>(null);

  const loadPolicies = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await listPricingPoliciesWithVersionsAction({ includeArchived });
      if (isReturnedError(result)) {
        setError(getErrorMessage(result));
        setPolicies([]);
        return;
      }
      setPolicies(result);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [includeArchived]);

  useEffect(() => {
    void loadPolicies();
  }, [loadPolicies]);

  const openCreateDialog = () => {
    setVersionTarget(null);
    setDraft(emptyDraft());
    setValidationError(null);
    setDialogMode('create');
  };

  const openVersionDialog = (item: MarketplacePricingPolicyWithVersions) => {
    const eff = item.effectiveVersion ?? item.versions[0] ?? null;
    setVersionTarget(item);
    setDraft({
      displayName: item.policy.displayName,
      description: item.policy.description ?? '',
      pricingMode: eff?.pricing_mode ?? 'markup',
      ratePercent: eff?.rate_decimal ? String(Number((Number(eff.rate_decimal) * 100).toFixed(4))) : '',
      fixedAmount: eff?.fixed_unit_price ? Number(eff.fixed_unit_price) : undefined,
      currencyCode: eff?.currency_code ?? format.currencyCode,
      unitOfMeasure: eff?.unit_of_measure ?? '',
      costAuthorityPolicy: eff?.cost_authority_policy ?? COST_AUTHORITY_NONE,
      repricingTiming: eff?.repricing_timing ?? 'next_service_period_boundary',
      autoApply: Boolean(eff?.auto_apply),
      effectiveStart: new Date().toISOString().slice(0, 10),
    });
    setValidationError(null);
    setDialogMode('version');
  };

  const validateAndSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setValidationError(null);

    if (dialogMode === 'create' && !draft.displayName.trim()) {
      setValidationError(t('marketplace.policies.errors.nameRequired', { defaultValue: 'Policy name is required.' }));
      return;
    }

    let rateDecimal: string | null = null;
    let fixedUnitPrice: string | null = null;

    if (draft.pricingMode === 'markup' || draft.pricingMode === 'target_margin') {
      const parsed = percentInputToRateDecimal(draft.ratePercent);
      if (parsed === null) {
        setValidationError(
          t('marketplace.policies.errors.nonNegativeRate', {
            defaultValue: 'Enter a non-negative percentage rate.',
          })
        );
        return;
      }
      if (draft.pricingMode === 'target_margin' && Number(parsed) >= 1) {
        setValidationError(
          t('marketplace.policies.errors.marginBelow100', {
            defaultValue: 'Target gross margin must be strictly below 100%.',
          })
        );
        return;
      }
      rateDecimal = parsed;
    } else if (draft.pricingMode === 'fixed_rate') {
      if (draft.fixedAmount === undefined || draft.fixedAmount < 0 || !Number.isFinite(draft.fixedAmount)) {
        setValidationError(
          t('marketplace.policies.errors.fixedAmountRequired', {
            defaultValue: 'Enter a non-negative fixed unit price.',
          })
        );
        return;
      }
      const digits = format.fractionDigits(draft.currencyCode);
      fixedUnitPrice = draft.fixedAmount.toFixed(digits);
    }

    setSaving(true);
    try {
      const costAuthority =
        draft.costAuthorityPolicy === COST_AUTHORITY_NONE
          ? null
          : (draft.costAuthorityPolicy as MarketplaceCostSourceKind);

      const res =
        dialogMode === 'version' && versionTarget
          ? await createPricingPolicyVersionAction({
              policyId: versionTarget.policy.policyId,
              pricingMode: draft.pricingMode,
              rateDecimal,
              fixedUnitPrice,
              currencyCode: draft.currencyCode || null,
              unitOfMeasure: draft.unitOfMeasure.trim() || null,
              costAuthorityPolicy: costAuthority,
              repricingTiming: draft.repricingTiming,
              autoApply: draft.autoApply,
              effectiveStart: draft.effectiveStart,
            })
          : await createPricingPolicyAction({
              displayName: draft.displayName.trim(),
              description: draft.description.trim() || null,
              pricingMode: draft.pricingMode,
              rateDecimal,
              fixedUnitPrice,
              currencyCode: draft.currencyCode || null,
              unitOfMeasure: draft.unitOfMeasure.trim() || null,
              costAuthorityPolicy: costAuthority,
              repricingTiming: draft.repricingTiming,
              autoApply: draft.autoApply,
              effectiveStart: draft.effectiveStart,
            });

      if (isReturnedError(res)) {
        setValidationError(getErrorMessage(res));
        return;
      }
      toast.success(
        dialogMode === 'version'
          ? t('marketplace.policies.toast.versionCreated', { defaultValue: 'New pricing policy version saved.' })
          : t('marketplace.policies.toast.created', { defaultValue: 'Pricing policy created.' })
      );
      setDialogMode(null);
      await loadPolicies();
    } catch (err) {
      setValidationError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const confirmArchive = async () => {
    if (!archiveTarget) return;
    setSaving(true);
    try {
      const res = await archivePricingPolicyAction(archiveTarget.policy.policyId);
      if (isReturnedError(res)) {
        toast.error(getErrorMessage(res));
      } else {
        toast.success(t('marketplace.policies.toast.archived', { defaultValue: 'Pricing policy archived.' }));
        await loadPolicies();
      }
    } finally {
      setSaving(false);
      setArchiveTarget(null);
    }
  };

  // The minimum widths keep all seven columns on screen in a 1440 px window.
  const columns: ColumnDefinition<MarketplacePricingPolicyWithVersions>[] = useMemo(
    () => [
      {
        title: t('marketplace.policies.columns.name', { defaultValue: 'Policy' }),
        dataIndex: 'policy',
        id: 'policy-name',
        width: '200px',
        minWidth: '160px',
        render: (_: unknown, row) => (
          <div>
            <div className="font-medium text-[rgb(var(--color-text-900))]">{row.policy.displayName}</div>
            {row.policy.description && (
              <div className="text-xs text-[rgb(var(--color-text-600))]">{row.policy.description}</div>
            )}
          </div>
        ),
      },
      {
        title: t('marketplace.policies.columns.mode', { defaultValue: 'Rule' }),
        dataIndex: 'effectiveVersion',
        keep: 1,
        id: 'policy-rule',
        width: '150px',
        minWidth: '130px',
        render: (_: unknown, row) => {
          const eff = row.effectiveVersion ?? row.versions[0];
          if (!eff) return '—';
          if (eff.pricing_mode === 'markup') {
            return t('marketplace.policies.modeSummary.markup', {
              defaultValue: 'Markup {{rate}}',
              rate: formatRatePercent(eff.rate_decimal),
            });
          }
          if (eff.pricing_mode === 'target_margin') {
            return t('marketplace.policies.modeSummary.targetMargin', {
              defaultValue: 'Target margin {{rate}}',
              rate: formatRatePercent(eff.rate_decimal),
            });
          }
          if (eff.pricing_mode === 'fixed_rate') {
            return t('marketplace.policies.modeSummary.fixedRate', {
              defaultValue: 'Fixed {{amount}}',
              amount: formatDecimalMoney(format, eff.fixed_unit_price, eff.currency_code),
            });
          }
          return t('marketplace.policies.modeSummary.catalogPrice', { defaultValue: 'Catalogue price' });
        },
      },
      {
        title: t('marketplace.policies.columns.timing', { defaultValue: 'Repricing timing' }),
        dataIndex: 'effectiveVersion',
        keep: 3,
        id: 'policy-timing',
        width: '220px',
        minWidth: '160px',
        render: (_: unknown, row) => {
          const eff = row.effectiveVersion ?? row.versions[0];
          if (!eff) return '—';
          return eff.repricing_timing === 'renewal_only'
            ? t('marketplace.policies.timing.renewalOnly', { defaultValue: 'Renewal only' })
            : t('marketplace.policies.timing.nextBoundary', { defaultValue: 'Next service period boundary' });
        },
      },
      {
        title: t('marketplace.policies.columns.authority', { defaultValue: 'Cost authority' }),
        dataIndex: 'effectiveVersion',
        keep: 4,
        id: 'policy-authority',
        width: '180px',
        minWidth: '140px',
        render: (_: unknown, row) => {
          const eff = row.effectiveVersion ?? row.versions[0];
          return eff?.cost_authority_policy ? (
            <Badge variant="secondary">{costAuthorityLabel(t, eff.cost_authority_policy)}</Badge>
          ) : (
            <span className="text-xs text-[rgb(var(--color-text-500))]">
              {t('marketplace.policies.authority.inheritOffer', { defaultValue: 'From offer' })}
            </span>
          );
        },
      },
      {
        title: t('marketplace.policies.columns.version', { defaultValue: 'Version' }),
        dataIndex: 'versions',
        keep: 5,
        id: 'policy-version',
        width: '150px',
        minWidth: '130px',
        render: (_: unknown, row) => {
          const eff = row.effectiveVersion ?? row.versions[0];
          return eff ? `v${eff.version_number} (${formatIsoDateShort(String(eff.effective_start))})` : '—';
        },
      },
      {
        title: t('marketplace.policies.columns.status', { defaultValue: 'Status' }),
        dataIndex: 'policy',
        keep: 2,
        id: 'policy-status',
        width: '180px',
        minWidth: '165px',
        render: (_: unknown, row) => (
          <div className="flex items-center gap-1.5">
            <Badge variant={row.policy.status === 'active' ? 'success' : 'default-muted'}>
              {policyStatusLabel(t, row.policy.status)}
            </Badge>
            {row.effectiveVersion?.auto_apply && (
              <Badge variant="info">{t('marketplace.policies.autoApply', { defaultValue: 'Auto-apply' })}</Badge>
            )}
          </div>
        ),
      },
      {
        title: t('marketplace.policies.columns.actions', { defaultValue: 'Actions' }),
        dataIndex: 'policy',
        keep: 'always',
        id: 'policy-actions',
        // Row buttons cannot end in "…": wide enough for them in every language. In a narrower window
        // they do not shrink, so "New version" shows its plus alone.
        width: '240px',
        minWidth: '210px',
        sortable: false,
        render: (_: unknown, row) =>
          row.policy.status === 'active' ? (
            <div className="flex items-center gap-2 [&>*]:shrink-0">
              <CreateButton
                id={`marketplace-policy-new-version-${row.policy.policyKey}`}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => openVersionDialog(row)}
                label={t('marketplace.policies.actions.newVersion', { defaultValue: 'New version' })}
              />
              <Button
                id={`marketplace-policy-archive-${row.policy.policyKey}`}
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setArchiveTarget(row)}
              >
                <Archive className="h-3.5 w-3.5" />
              </Button>
            </div>
          ) : null,
      },
    ],
    [format, t]
  );

  const dialogFooter = (
    <div className="flex justify-end gap-2">
      <Button
        id="marketplace-policy-dialog-cancel"
        type="button"
        variant="outline"
        onClick={() => setDialogMode(null)}
      >
        {t('common:actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button
        id="marketplace-policy-dialog-save"
        type="button"
        disabled={saving}
        onClick={() =>
          (document.getElementById('marketplace-policy-form') as HTMLFormElement | null)?.requestSubmit()
        }
      >
        {saving
          ? t('common:actions.saving')
          : dialogMode === 'version'
            ? t('marketplace.policies.actions.saveVersion', { defaultValue: 'Append version' })
            : t('marketplace.policies.actions.createPolicy', { defaultValue: 'Create policy' })}
      </Button>
    </div>
  );

  return (
    <SettingsSection
      wide
      title={t('marketplace.policies.title', { defaultValue: 'Marketplace pricing policies' })}
      description={t('marketplace.policies.description', {
        defaultValue:
          'Reusable append-only pricing rules for markup, target gross margin, fixed rate, or catalogue price publication.',
      })}
      actions={(
        <Button
          id="marketplace-policies-refresh"
          type="button"
          variant="outline"
          onClick={() => void loadPolicies()}
          disabled={loading}
        >
          <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
          {t('common:actions.refresh', { defaultValue: 'Refresh' })}
        </Button>
      )}
    >
      <ListFilterToolbar controller={list} />

      {error && (
        <Alert id="marketplace-policies-error" variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {loading ? (
        <LoadingIndicator
          layout="stacked"
          className="py-8"
          text={t('marketplace.policies.loading', { defaultValue: 'Loading pricing policies...' })}
          spinnerProps={{ size: 'sm' }}
        />
      ) : (
        <DataTable
          id="marketplace-policies-table"
          columns={columns}
          pagination
          {...list.table}
        />
      )}

      <SettingsRow>
        <CreateButton
          id="marketplace-policies-create"
          type="button"
          onClick={openCreateDialog}
          label={t('marketplace.policies.actions.new', { defaultValue: 'New pricing policy' })}
        />
      </SettingsRow>

      <Dialog
        id="marketplace-policy-dialog"
        isOpen={dialogMode !== null}
        onClose={() => setDialogMode(null)}
        title={
          dialogMode === 'version'
            ? t('marketplace.policies.dialog.versionTitle', {
                defaultValue: 'New version for {{name}}',
                name: versionTarget?.policy.displayName ?? '',
              })
            : t('marketplace.policies.dialog.createTitle', { defaultValue: 'Create pricing policy' })
        }
        className="max-w-lg"
        footer={dialogFooter}
      >
        <DialogContent>
          <form id="marketplace-policy-form" onSubmit={validateAndSubmit} className="mt-2 space-y-4">
            {validationError && (
              <Alert id="marketplace-policy-form-error" variant="destructive">
                <AlertDescription>{validationError}</AlertDescription>
              </Alert>
            )}

            {dialogMode === 'create' && (
              <>
                <div>
                  <Label htmlFor="marketplace-policy-name">
                    {t('marketplace.policies.fields.name', { defaultValue: 'Policy name' })}
                  </Label>
                  <Input
                    id="marketplace-policy-name"
                    value={draft.displayName}
                    onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
                    placeholder={t('marketplace.policies.fields.namePlaceholder', {
                      defaultValue: 'e.g. Standard 20% target margin',
                    })}
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="marketplace-policy-description">
                    {t('marketplace.policies.fields.description', { defaultValue: 'Description' })}
                  </Label>
                  <Input
                    id="marketplace-policy-description"
                    value={draft.description}
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  />
                </div>
              </>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="marketplace-policy-mode">
                  {t('marketplace.policies.fields.mode', { defaultValue: 'Pricing mode' })}
                </Label>
                <CustomSelect
                  id="marketplace-policy-mode"
                  value={draft.pricingMode}
                  onValueChange={(value) =>
                    setDraft({ ...draft, pricingMode: value as MarketplacePricingMode })
                  }
                  options={[
                    { value: 'markup', label: t('marketplace.policies.modes.markup', { defaultValue: 'Cost markup (%)' }) },
                    {
                      value: 'target_margin',
                      label: t('marketplace.policies.modes.targetMargin', { defaultValue: 'Target gross margin (%)' }),
                    },
                    { value: 'fixed_rate', label: t('marketplace.policies.modes.fixedRate', { defaultValue: 'Fixed unit rate' }) },
                    {
                      value: 'catalog_price',
                      label: t('marketplace.policies.modes.catalogPrice', { defaultValue: 'Catalogue price' }),
                    },
                  ]}
                />
              </div>

              <div>
                <Label htmlFor="marketplace-policy-currency">
                  {t('marketplace.policies.fields.currency', { defaultValue: 'Currency constraint' })}
                </Label>
                <CurrencyPicker
                  id="marketplace-policy-currency"
                  value={draft.currencyCode}
                  onValueChange={(value) => setDraft({ ...draft, currencyCode: value })}
                />
              </div>
            </div>

            {(draft.pricingMode === 'markup' || draft.pricingMode === 'target_margin') && (
              <div>
                <Label htmlFor="marketplace-policy-rate-percent">
                  {draft.pricingMode === 'target_margin'
                    ? t('marketplace.policies.fields.targetMarginPercent', {
                        defaultValue: 'Target gross margin (%) — strictly below 100%',
                      })
                    : t('marketplace.policies.fields.markupPercent', {
                        defaultValue: 'Markup percentage (%) — non-negative',
                      })}
                </Label>
                <NumericInput
                  id="marketplace-policy-rate-percent"
                  required
                  maxDecimals={4}
                  min={0}
                  max={draft.pricingMode === 'target_margin' ? 99.9999 : undefined}
                  value={textToNumber(draft.ratePercent)}
                  onChange={(value) => setDraft({ ...draft, ratePercent: numberToText(value) })}
                />
              </div>
            )}

            {draft.pricingMode === 'fixed_rate' && (
              <div>
                <Label htmlFor="marketplace-policy-fixed-price">
                  {t('marketplace.policies.fields.fixedPrice', { defaultValue: 'Fixed unit sell price' })}
                </Label>
                <CurrencyInput
                  id="marketplace-policy-fixed-price"
                  value={draft.fixedAmount}
                  onChange={(value) => setDraft({ ...draft, fixedAmount: value })}
                  currencyCode={draft.currencyCode || format.currencyCode}
                  required
                />
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="marketplace-policy-timing">
                  {t('marketplace.policies.fields.repricingTiming', { defaultValue: 'Repricing timing' })}
                </Label>
                <CustomSelect
                  id="marketplace-policy-timing"
                  value={draft.repricingTiming}
                  onValueChange={(value) =>
                    setDraft({ ...draft, repricingTiming: value as MarketplaceRepricingTiming })
                  }
                  options={[
                    {
                      value: 'next_service_period_boundary',
                      label: t('marketplace.policies.timing.nextBoundary', {
                        defaultValue: 'Next service period boundary',
                      }),
                    },
                    {
                      value: 'renewal_only',
                      label: t('marketplace.policies.timing.renewalOnly', { defaultValue: 'Renewal only' }),
                    },
                  ]}
                />
              </div>

              <div>
                <Label htmlFor="marketplace-policy-cost-authority">
                  {t('marketplace.policies.fields.costAuthority', { defaultValue: 'Cost authority policy' })}
                </Label>
                <CustomSelect
                  id="marketplace-policy-cost-authority"
                  value={draft.costAuthorityPolicy}
                  onValueChange={(value) => setDraft({ ...draft, costAuthorityPolicy: value })}
                  options={[
                    {
                      value: COST_AUTHORITY_NONE,
                      label: t('marketplace.policies.authority.inheritOffer', { defaultValue: 'From offer' }),
                    },
                    { value: 'provider_api', label: costAuthorityLabel(t, 'provider_api') },
                    { value: 'csv_import', label: costAuthorityLabel(t, 'csv_import') },
                    { value: 'statement', label: costAuthorityLabel(t, 'statement') },
                    { value: 'manual', label: costAuthorityLabel(t, 'manual') },
                  ]}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="marketplace-policy-unit">
                  {t('marketplace.policies.fields.unit', { defaultValue: 'Unit constraint (optional)' })}
                </Label>
                <Input
                  id="marketplace-policy-unit"
                  value={draft.unitOfMeasure}
                  onChange={(e) => setDraft({ ...draft, unitOfMeasure: e.target.value })}
                  placeholder={t('marketplace.policies.fields.unitPlaceholder', { defaultValue: 'e.g. seat' })}
                />
              </div>
              <div>
                <Label htmlFor="marketplace-policy-effective-start">
                  {t('marketplace.policies.fields.effectiveStart', { defaultValue: 'Effective from' })}
                </Label>
                <Input
                  id="marketplace-policy-effective-start"
                  type="date"
                  value={draft.effectiveStart}
                  onChange={(e) => setDraft({ ...draft, effectiveStart: e.target.value })}
                  required
                />
              </div>
            </div>

            <SwitchWithLabel
              id="marketplace-policy-auto-apply"
              checked={draft.autoApply}
              onCheckedChange={(checked) => setDraft({ ...draft, autoApply: checked })}
              label={t('marketplace.policies.fields.autoApply', {
                defaultValue: 'Allow authorized automatic repricing on eligible boundaries',
              })}
            />
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmationDialog
        id="marketplace-policy-archive-confirm"
        isOpen={archiveTarget !== null}
        onClose={() => setArchiveTarget(null)}
        onConfirm={confirmArchive}
        title={t('marketplace.policies.archive.title', { defaultValue: 'Archive pricing policy' })}
        message={t('marketplace.policies.archive.message', {
          defaultValue: 'Archive "{{name}}"? Existing historical pricing decisions remain preserved.',
          name: archiveTarget?.policy.displayName ?? '',
        })}
        confirmLabel={t('marketplace.policies.actions.archive', { defaultValue: 'Archive' })}
        isConfirming={saving}
      />
    </SettingsSection>
  );
}
