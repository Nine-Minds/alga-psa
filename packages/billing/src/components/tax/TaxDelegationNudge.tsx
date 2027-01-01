'use client';

import React from 'react';
import toast from 'react-hot-toast';
import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Cloud } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getTenantTaxSettings, updateTenantTaxSettings } from '@alga-psa/billing/actions/taxSettingsActions';

type SupportedAdapter = { key: 'xero' | 'qbo'; label: string; statusParam: string };

const SUPPORTED_ADAPTERS: SupportedAdapter[] = [
  { key: 'xero', label: 'Xero', statusParam: 'xero_status' },
  { key: 'qbo', label: 'QuickBooks Online', statusParam: 'qbo_status' },
];

type ReturnedActionError = ActionMessageError | ActionPermissionError;

const isReturnedActionError = (value: unknown): value is ReturnedActionError =>
  isActionMessageError(value) || isActionPermissionError(value);

function detectJustConnectedAdapter(searchParams: URLSearchParams | null): SupportedAdapter | null {
  if (!searchParams) return null;
  for (const adapter of SUPPORTED_ADAPTERS) {
    if (searchParams.get(adapter.statusParam) === 'success') {
      return adapter;
    }
  }
  return null;
}

export function TaxDelegationNudge(): React.JSX.Element | null {
  const { t } = useTranslation('msp/billing-settings');
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const justConnected = React.useMemo(
    () => detectJustConnectedAdapter(searchParams as URLSearchParams | null),
    [searchParams],
  );

  const [currentSource, setCurrentSource] = React.useState<string | null>(null);
  const [loaded, setLoaded] = React.useState(false);
  const [dismissed, setDismissed] = React.useState(false);
  const [applying, setApplying] = React.useState(false);

  React.useEffect(() => {
    if (!justConnected) {
      setLoaded(true);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const settings = await getTenantTaxSettings();
        if (cancelled) return;
        if (isReturnedActionError(settings)) {
          handleError(settings, t('tax.delegation.nudge.errors.loadSettings', { defaultValue: 'Unable to load current tax settings.' }));
          return;
        }
        setCurrentSource(settings?.default_tax_source ?? 'internal');
      } catch (err) {
        handleError(err, t('tax.delegation.nudge.errors.loadSettings', { defaultValue: 'Unable to load current tax settings.' }));
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [justConnected]);

  const stripStatusParam = React.useCallback(() => {
    if (!justConnected || !searchParams || !pathname) return;
    const next = new URLSearchParams(searchParams.toString());
    next.delete(justConnected.statusParam);
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [justConnected, pathname, router, searchParams]);

  const handleEnable = async () => {
    if (!justConnected) return;
    setApplying(true);
    try {
      const result = await updateTenantTaxSettings({
        default_tax_source: 'external',
        allow_external_tax_override: true,
      });
      if (isReturnedActionError(result)) {
        handleError(result);
        return;
      }
      toast.success(
        t('tax.delegation.nudge.toast.enabled', {
          defaultValue: '{{provider}} will calculate tax on new invoices. You can change this in Billing settings.',
          provider: justConnected.label,
        }),
      );
      setDismissed(true);
      stripStatusParam();
    } catch (err) {
      handleError(err, t('tax.delegation.errors.enableFailed', { defaultValue: 'Failed to enable external tax calculation.' }));
    } finally {
      setApplying(false);
    }
  };

  const handleKeepInternal = () => {
    setDismissed(true);
    stripStatusParam();
  };

  if (!justConnected || !loaded || dismissed) return null;
  if (currentSource && currentSource !== 'internal') return null;

  return (
    <Alert variant="info" id="tax-delegation-nudge" className="mb-block">
      <Cloud className="h-4 w-4" />
      <AlertTitle>
        {t('tax.delegation.nudge.title', {
          defaultValue: 'Let {{provider}} calculate tax on future invoices?',
          provider: justConnected.label,
        })}
      </AlertTitle>
      <AlertDescription className="space-y-block">
        <p>
          {t('tax.delegation.nudge.description', {
            defaultValue:
              'Recommended. New invoices will post to {{provider}} without tax amounts, {{provider}} will apply its tax rules, and the calculated tax will sync back to Alga — keeping your two ledgers aligned. You can change this anytime in Billing → Tax settings.',
            provider: justConnected.label,
          })}
        </p>
        <div className="flex flex-wrap gap-toolbar">
          <Button
            id="tax-delegation-nudge-enable"
            size="sm"
            onClick={() => void handleEnable()}
            disabled={applying}
          >
            {applying
              ? t('tax.delegation.actions.applying', { defaultValue: 'Applying…' })
              : t('tax.delegation.nudge.actions.enable', {
                  defaultValue: 'Yes, use {{provider}}',
                  provider: justConnected.label,
                })}
          </Button>
          <Button
            id="tax-delegation-nudge-dismiss"
            size="sm"
            variant="outline"
            onClick={handleKeepInternal}
            disabled={applying}
          >
            {t('tax.delegation.nudge.actions.keepInternal', { defaultValue: 'Keep Alga calculating tax' })}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

export default TaxDelegationNudge;
