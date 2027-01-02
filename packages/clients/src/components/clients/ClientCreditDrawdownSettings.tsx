import React, { useEffect, useState } from 'react';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Label } from '@alga-psa/ui/components/Label';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import toast from 'react-hot-toast';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getServiceTypesForSelectionAsync, getResolvedCreditDrawdownPolicyAsync } from "../../lib/billingHelpers";
import { consumeInitial } from '../../lib/consumeInitial';
import { getClientContractLineSettingsAsync, updateClientContractLineSettingsAsync } from "../../lib/clientContractLineSettingsClient";

// Local type definition to avoid circular dependency
interface BillingSettings {
  zeroDollarInvoiceHandling?: 'normal' | 'finalized';
  suppressZeroDollarInvoices?: boolean;
  enableCreditExpiration?: boolean;
  creditExpirationDays?: number;
  creditExpirationNotificationDays?: number[];
  creditAutoApplyEnabled?: boolean | null;
  creditApplicationOrder?: 'expiration_first' | 'oldest_first' | 'newest_first' | null;
  creditServiceTypeRestrictionMode?: 'all' | 'restricted' | null;
  creditEligibleServiceTypeIds?: string[] | null;
}

// The resolved tenant draw-down policy, used to populate the disabled "Use
// Default" controls and to seed the custom form when the user opts in.
interface ResolvedDrawdownPolicy {
  autoApplyEnabled: boolean;
  applicationOrder: 'expiration_first' | 'oldest_first' | 'newest_first';
  eligibleServiceTypeIds: string[] | null;
  serviceTypeRestrictionMode: 'all' | 'restricted';
}

// A client is "using defaults" when none of the three draw-down fields carry a
// client-level override. This keys off the fields being null/undefined, not off
// the row existing, so a row that keeps unrelated billing overrides (zero-dollar,
// expiration, external credit) but has cleared draw-down fields still reads as
// inheriting.
function hasDrawdownOverrides(settings: BillingSettings | null): boolean {
  if (!settings) return false;
  return (
    settings.creditAutoApplyEnabled != null ||
    settings.creditApplicationOrder != null ||
    settings.creditServiceTypeRestrictionMode != null
  );
}

interface ClientCreditDrawdownSettingsProps {
  clientId: string;
  initialSettings?: any | null;
  initialServiceTypes?: Awaited<ReturnType<typeof getServiceTypesForSelectionAsync>>;
  initialResolvedPolicy?: ResolvedDrawdownPolicy;
}

const ClientCreditDrawdownSettings: React.FC<ClientCreditDrawdownSettingsProps> = ({ clientId, initialSettings, initialServiceTypes, initialResolvedPolicy }) => {
  const { t } = useTranslation('msp/clients');
  const initialSettingsRef = React.useRef(initialSettings);
  const initialServiceTypesRef = React.useRef(initialServiceTypes);
  const initialResolvedRef = React.useRef<ResolvedDrawdownPolicy | undefined>(initialResolvedPolicy);
  const [settings, setSettings] = useState<BillingSettings | null>(null);
  const [resolvedPolicy, setResolvedPolicy] = useState<ResolvedDrawdownPolicy | null>(null);
  const [useDefault, setUseDefault] = useState(true);
  const [serviceTypes, setServiceTypes] = useState<Array<{ id: string; name: string; is_standard: boolean }>>([]);
  // No control may be interactive before the async loads settle: the pre-load
  // render would otherwise show "Use Default" checked with fallback values for
  // EVERY client, and a click in that window writes those fallbacks over the
  // client's persisted policy. Controls render only in 'ready'.
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    let cancelled = false;
    const loadSettings = async () => {
      setLoadState('loading');
      setSettings(null);
      setResolvedPolicy(null);
      setUseDefault(true);
      try {
        const [clientSettings, serviceTypeResult, resolved] = await Promise.all([
          consumeInitial(initialSettingsRef, () => getClientContractLineSettingsAsync(clientId)),
          consumeInitial(initialServiceTypesRef, () => getServiceTypesForSelectionAsync()),
          consumeInitial(initialResolvedRef, () => getResolvedCreditDrawdownPolicyAsync(clientId)),
        ]);
        if (cancelled) return;
        if (clientSettings) {
          setSettings(clientSettings);
          setUseDefault(!hasDrawdownOverrides(clientSettings));
        } else {
          setSettings(null);
          setUseDefault(true);
        }
        setResolvedPolicy(resolved);
        if (Array.isArray(serviceTypeResult)) {
          setServiceTypes(serviceTypeResult);
        }
        setLoadState('ready');
      } catch (error) {
        if (cancelled) return;
        setLoadState('error');
        handleError(error, t('clientCreditDrawdownSettings.loadError', { defaultValue: 'Failed to load settings' }));
      }
    };

    loadSettings();
    return () => {
      cancelled = true;
    };
  }, [clientId, t]);

  const handleAutoApplyChange = async (checked: boolean) => {
    // Belt-and-suspenders with the render gate: never write from a state that
    // was not seeded from this client's loaded settings.
    if (loadState !== 'ready') return;
    try {
      // Send only the field being changed; the shared update path leaves every
      // unrelated override untouched.
      const result = await updateClientContractLineSettingsAsync(clientId, {
        creditAutoApplyEnabled: checked,
      });
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
      } else if (result.success) {
        setSettings((prev) => ({ ...prev, creditAutoApplyEnabled: checked }));
        setUseDefault(false);
        toast.success(t('clientCreditDrawdownSettings.updatedSuccess', { defaultValue: 'Credit draw-down settings have been updated.' }));
      }
    } catch (error) {
      handleError(error, t('clientCreditDrawdownSettings.saveError', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handleOrderChange = async (value: string) => {
    if (loadState !== 'ready') return;
    try {
      const order = value as 'expiration_first' | 'oldest_first' | 'newest_first';
      // Send only the field being changed; the shared update path leaves every
      // unrelated override untouched.
      const result = await updateClientContractLineSettingsAsync(clientId, {
        creditApplicationOrder: order,
      });
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
      } else if (result.success) {
        setSettings((prev) => ({ ...prev, creditApplicationOrder: order }));
        setUseDefault(false);
        toast.success(t('clientCreditDrawdownSettings.updatedSuccess', { defaultValue: 'Credit draw-down settings have been updated.' }));
      }
    } catch (error) {
      handleError(error, t('clientCreditDrawdownSettings.saveError', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handleServiceTypeModeChange = async (value: string) => {
    if (loadState !== 'ready') return;
    try {
      if (value === 'inherit') {
        // Revert only this field to the tenant default.
        const result = await updateClientContractLineSettingsAsync(clientId, {
          creditServiceTypeRestrictionMode: null,
        });
        if (isActionPermissionError(result)) {
          handleError(result.permissionError);
        } else if (result.success) {
          setSettings((prev) => ({
            ...prev,
            creditServiceTypeRestrictionMode: null,
            creditEligibleServiceTypeIds: null,
          }));
          toast.success(t('clientCreditDrawdownSettings.updatedSuccess', { defaultValue: 'Credit draw-down settings have been updated.' }));
        }
      } else if (value === 'all') {
        // Explicit unrestricted override.
        const result = await updateClientContractLineSettingsAsync(clientId, {
          creditServiceTypeRestrictionMode: 'all',
        });
        if (isActionPermissionError(result)) {
          handleError(result.permissionError);
        } else if (result.success) {
          setSettings((prev) => ({
            ...prev,
            creditServiceTypeRestrictionMode: 'all',
            creditEligibleServiceTypeIds: null,
          }));
          setUseDefault(false);
          toast.success(t('clientCreditDrawdownSettings.updatedSuccess', { defaultValue: 'Credit draw-down settings have been updated.' }));
        }
      } else {
        // "Only selected types": enter selection without persisting yet — a
        // restricted mode requires a non-empty list, so it is committed together
        // with the first selection below.
        setSettings((prev) => ({ ...prev, creditServiceTypeRestrictionMode: 'restricted' }));
        setUseDefault(false);
      }
    } catch (error) {
      handleError(error, t('clientCreditDrawdownSettings.saveError', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handleServiceTypeToggle = async (serviceTypeId: string, checked: boolean) => {
    if (loadState !== 'ready') return;
    try {
      const current = settings?.creditEligibleServiceTypeIds ?? [];
      const next = checked
        ? Array.from(new Set([...current, serviceTypeId]))
        : current.filter((id) => id !== serviceTypeId);
      if (next.length === 0) {
        // Deselecting the last type reverts to the tenant default.
        const result = await updateClientContractLineSettingsAsync(clientId, {
          creditServiceTypeRestrictionMode: null,
        });
        if (isActionPermissionError(result)) {
          handleError(result.permissionError);
        } else if (result.success) {
          setSettings((prev) => ({
            ...prev,
            creditServiceTypeRestrictionMode: null,
            creditEligibleServiceTypeIds: null,
          }));
          toast.success(t('clientCreditDrawdownSettings.updatedSuccess', { defaultValue: 'Credit draw-down settings have been updated.' }));
        }
        return;
      }
      const result = await updateClientContractLineSettingsAsync(clientId, {
        creditServiceTypeRestrictionMode: 'restricted',
        creditEligibleServiceTypeIds: next,
      });
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
      } else if (result.success) {
        setSettings((prev) => ({
          ...prev,
          creditServiceTypeRestrictionMode: 'restricted',
          creditEligibleServiceTypeIds: next,
        }));
        setUseDefault(false);
        toast.success(t('clientCreditDrawdownSettings.updatedSuccess', { defaultValue: 'Credit draw-down settings have been updated.' }));
      }
    } catch (error) {
      handleError(error, t('clientCreditDrawdownSettings.saveError', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handleUseDefaultChange = async (checked: boolean) => {
    if (loadState !== 'ready') return;
    try {
      if (checked) {
        // Revert only the three draw-down fields to inherit; the shared update
        // path nulls them while leaving every unrelated override (zero-dollar
        // handling, expiration, external credit) intact.
        const result = await updateClientContractLineSettingsAsync(clientId, {
          creditAutoApplyEnabled: null,
          creditApplicationOrder: null,
          creditServiceTypeRestrictionMode: null,
        });
        if (isActionPermissionError(result)) {
          handleError(result.permissionError);
        } else if (result.success) {
          setSettings(null);
          setUseDefault(true);
          // The resolved policy now follows the tenant defaults; refresh it so
          // the disabled controls keep reflecting the tenant's actual values.
          try {
            const resolved = await getResolvedCreditDrawdownPolicyAsync(clientId);
            setResolvedPolicy(resolved);
          } catch (error) {
            handleError(error, t('clientCreditDrawdownSettings.loadError', { defaultValue: 'Failed to load settings' }));
          }
          toast.success(t('clientCreditDrawdownSettings.useDefaultSuccess', { defaultValue: 'Client will now use default credit draw-down settings.' }));
        }
      } else {
        // Enable client-specific draw-down seeded from the *resolved* policy,
        // so flipping to custom is a no-op on the effective policy until the
        // user actually edits a field. Never touch unrelated overrides.
        // The seed comes ONLY from the loaded resolved policy — a hardcoded
        // fallback here is exactly the write that clobbered persisted custom
        // policies when clicked before (or after a failed) load.
        if (!resolvedPolicy) return;
        const seed = resolvedPolicy;
        const newSettings: BillingSettings = {
          creditAutoApplyEnabled: seed.autoApplyEnabled,
          creditApplicationOrder: seed.applicationOrder,
          creditServiceTypeRestrictionMode: seed.serviceTypeRestrictionMode,
          creditEligibleServiceTypeIds: seed.eligibleServiceTypeIds,
        };
        const result = await updateClientContractLineSettingsAsync(clientId, newSettings);
        if (isActionPermissionError(result)) {
          handleError(result.permissionError);
        } else if (result.success) {
          setSettings(newSettings);
          setUseDefault(false);
          toast.success(t('clientCreditDrawdownSettings.clientSpecificEnabled', { defaultValue: 'Client-specific credit draw-down settings enabled.' }));
        }
      }
    } catch (error) {
      handleError(error, t('clientCreditDrawdownSettings.updateError', { defaultValue: 'Failed to update settings' }));
    }
  };

  const orderOptions = [
    { value: 'expiration_first', label: t('clientCreditDrawdownSettings.order.expirationFirst', { defaultValue: 'Expiring soonest first' }) },
    { value: 'oldest_first', label: t('clientCreditDrawdownSettings.order.oldestFirst', { defaultValue: 'Oldest credit first' }) },
    { value: 'newest_first', label: t('clientCreditDrawdownSettings.order.newestFirst', { defaultValue: 'Newest credit first' }) },
  ];

  // When "Use Default Settings" is active, the disabled controls show the
  // resolved tenant policy (not hardcoded placeholders); when custom, they show
  // the client's own overrides, falling back per-field to the resolved policy
  // for fields the client has not overridden. The controls only render once
  // loading settles, so these never display pre-load fallback values.
  const effectiveAutoApply = useDefault
    ? (resolvedPolicy?.autoApplyEnabled ?? true)
    : (settings?.creditAutoApplyEnabled ?? resolvedPolicy?.autoApplyEnabled ?? true);
  const effectiveOrder = useDefault
    ? (resolvedPolicy?.applicationOrder ?? 'expiration_first')
    : (settings?.creditApplicationOrder ?? resolvedPolicy?.applicationOrder ?? 'expiration_first');

  // The service-type restriction is an explicit three-way choice. When the
  // master "Use Default Settings" is active the control is disabled and shows
  // "inherit"; otherwise it reflects the client's own mode.
  const serviceTypeChoice = useDefault
    ? 'inherit'
    : (settings?.creditServiceTypeRestrictionMode === 'all'
        ? 'all'
        : settings?.creditServiceTypeRestrictionMode === 'restricted'
          ? 'restricted'
          : 'inherit');
  const selectedEligibleIds = settings?.creditEligibleServiceTypeIds ?? [];
  const inheritedRestrictedNames = (resolvedPolicy?.eligibleServiceTypeIds ?? [])
    .map((id) => serviceTypes.find((st) => st.id === id)?.name ?? id)
    .join(', ');

  const serviceTypeModeOptions = [
    { value: 'inherit', label: t('clientCreditDrawdownSettings.serviceTypes.mode.inherit', { defaultValue: 'Use tenant default' }) },
    { value: 'all', label: t('clientCreditDrawdownSettings.serviceTypes.mode.all', { defaultValue: 'All service types' }) },
    { value: 'restricted', label: t('clientCreditDrawdownSettings.serviceTypes.mode.restricted', { defaultValue: 'Only selected types' }) },
  ];

  // Nothing interactive renders before the load settles: a pre-load render
  // cannot know whether this client inherits or carries a custom policy, and
  // any click against guessed state writes the guess over the persisted row.
  // On load failure the panel stays inert — writing from unknown state is the
  // same clobber with an error toast in front of it.
  if (loadState !== 'ready' || !resolvedPolicy) {
    return (
      <div className="mt-block">
        <div className="text-base mb-block font-medium text-[rgb(var(--color-text-900))]">
          {t('clientCreditDrawdownSettings.title', { defaultValue: 'Credit draw-down settings' })}
        </div>
        <p className="text-sm text-muted-foreground">
          {loadState === 'error' || (loadState === 'ready' && !resolvedPolicy)
            ? t('clientCreditDrawdownSettings.loadError', { defaultValue: 'Failed to load settings' })
            : t('common.states.loading', { defaultValue: 'Loading...' })}
        </p>
      </div>
    );
  }

  return (
    <div className="mt-block">
      <div>
        <div className="text-base mb-block font-medium text-[rgb(var(--color-text-900))]">
          {t('clientCreditDrawdownSettings.title', { defaultValue: 'Credit draw-down settings' })}
        </div>
        <div className="space-y-field">
          <div className="flex items-center space-x-toolbar">
            <Switch
              id="use-default-credit-drawdown"
              checked={useDefault}
              onCheckedChange={handleUseDefaultChange}
            />
            <div className="space-y-label">
              <Label htmlFor="use-default-credit-drawdown">{t('clientCreditDrawdownSettings.useDefault', { defaultValue: 'Use default settings' })}</Label>
              <p className="text-sm text-muted-foreground">
                {t('clientCreditDrawdownSettings.useDefaultHelp', { defaultValue: 'Use the system-wide default settings for credit draw-down' })}
              </p>
            </div>
          </div>

          <div className={useDefault ? 'opacity-50 pointer-events-none' : ''}>
            <div className="flex items-center space-x-toolbar mb-field">
              <Switch
                id="client-credit-auto-apply-enabled"
                checked={effectiveAutoApply}
                onCheckedChange={handleAutoApplyChange}
                disabled={useDefault}
              />
              <div className="space-y-label">
                <Label htmlFor="client-credit-auto-apply-enabled">
                  {t('clientCreditDrawdownSettings.autoApply', { defaultValue: 'Automatically apply credit at finalization' })}
                </Label>
                <p className="text-sm text-muted-foreground">
                  {t('clientCreditDrawdownSettings.autoApplyHelp', { defaultValue: 'When enabled, available credit is applied automatically when an invoice is finalized' })}
                </p>
              </div>
            </div>

            <div className="space-y-help mb-field">
              <CustomSelect
                id="client-credit-application-order"
                options={orderOptions}
                value={effectiveOrder}
                onValueChange={handleOrderChange}
                placeholder={t('clientCreditDrawdownSettings.selectOrder', { defaultValue: 'Select credit order' })}
                label={t('clientCreditDrawdownSettings.orderLabel', { defaultValue: 'Credit application order' })}
                disabled={useDefault}
              />
              <p className="text-sm text-muted-foreground">
                {t('clientCreditDrawdownSettings.orderHelp', { defaultValue: 'Choose the order in which credits are consumed' })}
              </p>
            </div>

            <div className="space-y-field">
              <CustomSelect
                id="client-credit-service-type-restriction-mode"
                options={serviceTypeModeOptions}
                value={serviceTypeChoice}
                onValueChange={handleServiceTypeModeChange}
                placeholder={t('clientCreditDrawdownSettings.serviceTypes.mode.placeholder', { defaultValue: 'Select service type restriction' })}
                label={t('clientCreditDrawdownSettings.serviceTypesLabel', { defaultValue: 'Eligible service types' })}
                disabled={useDefault}
              />
              <p className="text-sm text-muted-foreground">
                {t('clientCreditDrawdownSettings.serviceTypesHelp', { defaultValue: 'Choose whether credit can be applied to all charges or only to charges for the selected service types.' })}
              </p>
              {useDefault && resolvedPolicy?.serviceTypeRestrictionMode === 'restricted' && (
                <p className="text-xs text-muted-foreground">
                  {t('clientCreditDrawdownSettings.serviceTypes.inheritedRestricted', {
                    defaultValue: 'Tenant default: only selected types ({{types}}).',
                    types: inheritedRestrictedNames,
                  })}
                </p>
              )}
              {serviceTypeChoice === 'restricted' && (
                <div className="space-y-head rounded-md border border-[rgb(var(--color-border-200))] p-tile">
                  {serviceTypes.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {t('clientCreditDrawdownSettings.noServiceTypes', { defaultValue: 'No service types configured.' })}
                    </p>
                  ) : (
                    serviceTypes.map((serviceType) => (
                      <Checkbox
                        key={serviceType.id}
                        id={`client-credit-eligible-service-type-${serviceType.id}`}
                        label={serviceType.name}
                        checked={selectedEligibleIds.includes(serviceType.id)}
                        onChange={(event) => handleServiceTypeToggle(serviceType.id, event.target.checked)}
                      />
                    ))
                  )}
                  <p className="text-xs text-muted-foreground">
                    {t('clientCreditDrawdownSettings.serviceTypes.restricted', { defaultValue: 'Credit is restricted to the selected service types. Select at least one to save.' })}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ClientCreditDrawdownSettings;
