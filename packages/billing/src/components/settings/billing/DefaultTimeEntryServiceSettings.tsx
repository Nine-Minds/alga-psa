'use client';

import React from 'react';
import { SettingsField } from '@alga-psa/ui/components/SettingsSection';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import toast from 'react-hot-toast';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { updateDefaultBillingSettings } from '../../../actions/billingSettingsActions';
import { getServices } from '../../../actions/serviceActions';
import { useDefaultBillingSettings } from './DefaultBillingSettingsProvider';

/**
 * Tenant-wide fallback service used when a technician adds time to a ticket and
 * the client has no default of its own. Options come from the same hourly
 * service catalog the time-entry selector uses.
 */
const DefaultTimeEntryServiceSettings = (): React.JSX.Element => {
  const { t } = useTranslation('msp/billing-settings');
  // One read for the whole General tab; on its own, this card still loads for itself.
  const { load: loadBillingSettings, applySaved } = useDefaultBillingSettings();
  const [serviceId, setServiceId] = React.useState<string>('');
  const [options, setOptions] = React.useState<Array<{ value: string; label: string }>>([]);
  const [isLoading, setIsLoading] = React.useState(true);
  // Some i18n setups return a fresh bound `t` on every render. Listing it as an
  // effect dependency would re-run the load after every state update and hammer
  // the server action. The ref keeps the latest translator for error messages
  // while the effect itself depends only on stable inputs (mount here).
  const tRef = React.useRef(t);
  tRef.current = t;

  // The settings: shared with the rest of the tab, and re-read when a sibling
  // card saves so this one never shows the value that was replaced.
  React.useEffect(() => {
    let cancelled = false;
    const loadSettings = async () => {
      try {
        const settings = await loadBillingSettings();
        if (cancelled) return;

        if (!isActionMessageError(settings) && !isActionPermissionError(settings)) {
          setServiceId(settings.defaultTimeEntryServiceId ?? '');
        }
      } catch (error) {
        if (cancelled) return;
        handleError(error, tRef.current('general.timeEntryService.errors.load', {
          defaultValue: 'Failed to load default time-entry service',
        }));
      }
    };

    loadSettings();
    return () => {
      cancelled = true;
    };
  }, [loadBillingSettings]);

  // The service options: this card's own, loaded once.
  React.useEffect(() => {
    let cancelled = false;
    const loadServices = async () => {
      try {
        const servicesResult = await getServices(1, 999, { item_kind: 'service', is_active: true, billing_method: 'hourly' });
        if (cancelled) return;

        const services =
          servicesResult && !isActionMessageError(servicesResult) && !isActionPermissionError(servicesResult)
            ? servicesResult.services
            : [];
        setOptions(services.map((service) => ({ value: service.service_id, label: service.service_name })));
      } catch (error) {
        if (cancelled) return;
        handleError(error, tRef.current('general.timeEntryService.errors.load', {
          defaultValue: 'Failed to load default time-entry service',
        }));
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    loadServices();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleChange = async (value: string) => {
    try {
      // Empty string = clear the default and fall back to no auto-selection.
      const result = await updateDefaultBillingSettings({
        defaultTimeEntryServiceId: value || null,
      });
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
        return;
      }
      if (isActionMessageError(result)) {
        handleError(result.actionError);
        return;
      }
      if (result.success) {
        setServiceId(value);
        applySaved({ defaultTimeEntryServiceId: value || null });
        toast.success(t('general.timeEntryService.toast.updated', {
          defaultValue: 'Default time-entry service updated.',
        }));
      }
    } catch (error) {
      handleError(error, t('general.timeEntryService.errors.save', {
        defaultValue: 'Failed to save default time-entry service',
      }));
    }
  };

  return (
    <SettingsField
      help={t('general.timeEntryService.help', {
        defaultValue:
          'Used for new ticket time entries when the client has no default of its own. The service must still be active and covered by the client contract.',
      })}
    >
      <CustomSelect
        id="default-time-entry-service"
        options={options}
        value={serviceId}
        onValueChange={handleChange}
        allowClear
        disabled={isLoading}
        placeholder={t('general.timeEntryService.placeholder', {
          defaultValue: 'No default service',
        })}
        label={t('general.timeEntryService.label', {
          defaultValue: 'Default time-entry service',
        })}
        className="!w-fit"
        containerClassName="mb-0"
      />
    </SettingsField>
  );
};

export default DefaultTimeEntryServiceSettings;
