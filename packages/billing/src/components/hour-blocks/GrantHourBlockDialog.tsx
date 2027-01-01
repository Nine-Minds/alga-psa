'use client';

import { useRef, useEffect, useMemo, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import { toCalendarDateString } from '@alga-psa/core';
import type { IService, ServiceContractLineCoverage } from '@alga-psa/types';
import { grantHourBlock, getHourBlockContractCoverage } from '@alga-psa/billing/actions/hourBlockActions';
import HourBlockCoverageNotice from './HourBlockCoverageNotice';
import { getServices } from '@alga-psa/billing/actions/serviceActions';

interface GrantHourBlockDialogProps {
  clientId: string;
  currencyCode: string;
  isOpen: boolean;
  onClose: () => void;
  onCreated: () => void;
}

export default function GrantHourBlockDialog({ clientId, currencyCode, isOpen, onClose, onCreated }: GrantHourBlockDialogProps) {
  const { t } = useTranslation('msp/hour-blocks');

  const [services, setServices] = useState<IService[]>([]);
  const [servicesLoading, setServicesLoading] = useState(false);
  const [selectedServiceId, setSelectedServiceId] = useState<string>('');
  const [hours, setHours] = useState<string>('');
  const [rate, setRate] = useState<string>('');
  const [expirationDate, setExpirationDate] = useState<Date | undefined>(undefined);
  const [scopeServiceIds, setScopeServiceIds] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [coverage, setCoverage] = useState<ServiceContractLineCoverage[]>([]);
  const [coverageUnscoped, setCoverageUnscoped] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setServicesLoading(true);
    setError(null);
    getServices(1, 999, { is_active: true, item_kind: 'service', billing_method: 'hourly' })
      .then((result) => {
        if (cancelled) return;
        if (isActionMessageError(result) || isActionPermissionError(result) || 'error' in result) {
          setServices([]);
          return;
        }
        setServices(result.services);
      })
      .catch(() => {
        if (!cancelled) setServices([]);
      })
      .finally(() => {
        if (!cancelled) setServicesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  // Advisory contract-overlap lookup: debounced, cancellable, and silent on any
  // failure — it must never block selling/granting.
  const scopeKey = useMemo(() => Array.from(scopeServiceIds).sort().join(','), [scopeServiceIds]);
  const expirationKey = expirationDate ? toCalendarDateString(expirationDate) : null;
  useEffect(() => {
    if (!isOpen || !selectedServiceId) {
      setCoverage([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      getHourBlockContractCoverage({
        clientId,
        serviceId: selectedServiceId,
        scopeServiceIds: scopeKey ? scopeKey.split(',') : [],
        expirationDate: expirationKey,
      })
        .then((result) => {
          if (cancelled) return;
          if (!result || isActionMessageError(result) || isActionPermissionError(result)) {
            setCoverage([]);
            return;
          }
          setCoverage(result.services);
          setCoverageUnscoped(result.unscoped);
        })
        .catch(() => {
          if (!cancelled) setCoverage([]);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, clientId, selectedServiceId, scopeKey, expirationKey]);

  const serviceOptions = useMemo(
    () => services.map((service) => ({ value: service.service_id, label: service.service_name })),
    [services],
  );

  const selectedService = useMemo(
    () => services.find((service) => service.service_id === selectedServiceId),
    [services, selectedServiceId],
  );

  useEffect(() => {
    if (selectedService) {
      setRate(String((selectedService.default_rate ?? 0) / 100));
    }
  }, [selectedService?.service_id]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleScope = (serviceId: string) => {
    setScopeServiceIds((prev) => {
      const next = new Set(prev);
      if (next.has(serviceId)) {
        next.delete(serviceId);
      } else {
        next.add(serviceId);
      }
      return next;
    });
  };

  const reset = () => {
    setSelectedServiceId('');
    setHours('');
    setRate('');
    setExpirationDate(undefined);
    setScopeServiceIds(new Set());
    setReason('');
    setError(null);
    setCoverage([]);
    setCoverageUnscoped(false);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const handleSubmit = async () => {
    const hoursNumber = Number(hours);

    if (saving.current) return;
    saving.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result = await grantHourBlock({
        clientId,
        serviceId: selectedServiceId,
        hours: hoursNumber,
        hourlyRate: Number(rate) > 0 ? Math.round(Number(rate) * 100) : undefined,
        expirationDate: expirationDate ? toCalendarDateString(expirationDate) : null,
        scopeServiceIds: Array.from(scopeServiceIds),
        reason: reason.trim(),
      });

      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }

      toast.success(t('grant.granted', { defaultValue: 'Hour block granted.' }));
      reset();
      onCreated();
      onClose();
    } catch (err) {
      console.error('Failed to grant hour block:', err);
      setError(t('grant.error', { defaultValue: 'Could not grant the hour block.' }));
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={t('grant.title', { defaultValue: 'Grant hour block' })}
      id="grant-hour-block-dialog"
      data-automation-id="grant-hour-block-dialog"
      footer={
        <FormActions
          id="grant-hour-block"
          cancelId="hb-cancel"
          saveId="hb-grant-submit"
          mode="create"
          saveLabel={t('grant.submit', { defaultValue: 'Grant block' })}
          isSaving={submitting}
          onCancel={handleClose}
          form="grant-hour-block-form"
        />
      }
    >
      <Form id="grant-hour-block-form" onSubmit={() => void handleSubmit()} error={error}>
        <FormField
          label={t('sell.serviceLabel', { defaultValue: 'Service' })}
          required
          error={!selectedServiceId ? t('sell.serviceRequired', { defaultValue: 'Select a service.' }) : null}
        >
          {servicesLoading ? (
            <Skeleton className="h-control w-full" />
          ) : (
            <SearchableSelect
              id="hb-grant-service"
              options={serviceOptions}
              value={selectedServiceId}
              onChange={setSelectedServiceId}
              placeholder={t('sell.servicePlaceholder', { defaultValue: 'Select a service' })}
              searchPlaceholder={t('sell.serviceSearchPlaceholder', { defaultValue: 'Search services...' })}
              emptyMessage={t('sell.serviceNoResults', { defaultValue: 'No services found' })}
              dropdownMode="overlay"
            />
          )}
        </FormField>

        <FormRow>
          <FormField
            label={t('sell.hoursLabel', { defaultValue: 'Hours' })}
            required
            error={(!Number.isFinite(Number(hours)) || Number(hours) <= 0)
              ? t('sell.hoursRequired', { defaultValue: 'Enter the number of hours.' })
              : null}
          >
            <NumericInput
              id="hb-grant-hours"
              min={0}
              step={0.5}
              value={textToNumber(hours)}
              onChange={(value) => setHours(numberToText(value))}
            />
          </FormField>
          <FormField
            label={t('sell.rateLabel', { defaultValue: 'Rate per hour ({{currency}})', currency: currencyCode })}
          >
            <CurrencyInput
              id="hb-grant-rate"
              disabled={!selectedServiceId}
              currencyCode={currencyCode}
              min={0}
              value={textToNumber(rate)}
              onChange={(value) => setRate(numberToText(value))}
            />
          </FormField>
        </FormRow>

        <FormField label={t('sell.expirationLabel', { defaultValue: 'Expiration' })}>
          <DatePicker
            id="hb-grant-expiration"
            clearable
            value={expirationDate}
            onChange={setExpirationDate}
            minDate={new Date()}
          />
        </FormField>

        <FormField
          label={t('sell.scopeLabel', { defaultValue: 'Scope — services this block covers (empty = all labor)' })}
        >
          <div className="max-h-40 space-y-fact overflow-y-auto rounded-md border border-[rgb(var(--color-border-100))] p-tile">
            {services.length === 0 ? (
              <p className="text-sm text-[rgb(var(--color-text-500))]">{t('sell.noServices', { defaultValue: 'No services available' })}</p>
            ) : (
              services.map((service) => (
                <FormField key={service.service_id} layout="inline" label={service.service_name}>
                  <Checkbox
                    id={`grant-hour-block-scope-${service.service_id}`}
                    checked={scopeServiceIds.has(service.service_id)}
                    onChange={() => toggleScope(service.service_id)}
                  />
                </FormField>
              ))
            )}
          </div>
        </FormField>

        <FormField
          label={t('grant.reasonLabel', { defaultValue: 'Reason' })}
          required
          error={!reason.trim() ? t('grant.reasonRequired', { defaultValue: 'A reason is required.' }) : null}
        >
          <TextArea id="hb-grant-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder={t('grant.reasonPlaceholder', { defaultValue: 'Why are these hours being granted?' })} />
        </FormField>

        {coverage.length > 0 && (
          <HourBlockCoverageNotice coverage={coverage} unscoped={coverageUnscoped} variant="alert" openLinksInNewTab />
        )}
      </Form>
    </Dialog>
  );
}
