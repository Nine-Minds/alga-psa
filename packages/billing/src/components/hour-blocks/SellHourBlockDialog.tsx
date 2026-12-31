'use client';

import { useRef, useEffect, useMemo, useState } from 'react';
import { Input } from '@alga-psa/ui/components/Input';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import { formatCurrencyFromMinorUnits, toCalendarDateString } from '@alga-psa/core';
import type { IService, ServiceContractLineCoverage } from '@alga-psa/types';
import { createHourBlockPurchaseInvoice, getHourBlockContractCoverage } from '@alga-psa/billing/actions/hourBlockActions';
import HourBlockCoverageNotice from './HourBlockCoverageNotice';
import { getServices } from '@alga-psa/billing/actions/serviceActions';

interface SellHourBlockDialogProps {
  clientId: string;
  currencyCode: string;
  isOpen: boolean;
  onClose: () => void;
  onCreated: () => void;
}

interface ServiceOption {
  value: string;
  label: string;
}

export default function SellHourBlockDialog({ clientId, currencyCode, isOpen, onClose, onCreated }: SellHourBlockDialogProps) {
  const { t } = useTranslation('msp/hour-blocks');

  const [services, setServices] = useState<IService[]>([]);
  const [servicesLoading, setServicesLoading] = useState(false);
  const [selectedServiceId, setSelectedServiceId] = useState<string>('');
  const [rate, setRate] = useState<string>('');
  const [hours, setHours] = useState<string>('');
  const [expirationDate, setExpirationDate] = useState<Date | undefined>(undefined);
  const [scopeServiceIds, setScopeServiceIds] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState('');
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

  const serviceOptions: ServiceOption[] = useMemo(
    () => services.map((service) => ({ value: service.service_id, label: service.service_name })),
    [services],
  );

  const selectedService = useMemo(
    () => services.find((service) => service.service_id === selectedServiceId),
    [services, selectedServiceId],
  );

  // When a service is picked, default the rate from its catalog default_rate.
  useEffect(() => {
    if (selectedService) {
      setRate(String((selectedService.default_rate ?? 0) / 100));
    }
  }, [selectedService?.service_id]); // eslint-disable-line react-hooks/exhaustive-deps

  const hoursNumber = Number(hours);
  const rateNumber = Number(rate);
  const total = Number.isFinite(hoursNumber) && Number.isFinite(rateNumber) && hoursNumber > 0 && rateNumber >= 0
    ? Math.round(hoursNumber * rateNumber * 100)
    : 0;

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
    setRate('');
    setHours('');
    setExpirationDate(undefined);
    setScopeServiceIds(new Set());
    setNotes('');
    setError(null);
    setCoverage([]);
    setCoverageUnscoped(false);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const handleSubmit = async () => {

    if (saving.current) return;
    saving.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result = await createHourBlockPurchaseInvoice({
        clientId,
        serviceId: selectedServiceId,
        hours: hoursNumber,
        hourlyRate: Math.round(rateNumber * 100),
        expirationDate: expirationDate ? toCalendarDateString(expirationDate) : null,
        scopeServiceIds: Array.from(scopeServiceIds),
        notes: notes.trim() || undefined,
      });

      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }

      toast.success(t('sell.submitted', {
        invoiceNumber: result.invoiceNumber,
        defaultValue: 'Draft invoice {{invoiceNumber}} created. Finalize it to activate the block.',
      }));
      reset();
      onCreated();
      onClose();
    } catch (err) {
      console.error('Failed to create hour block purchase:', err);
      setError(t('sell.invoiceError', { defaultValue: 'Could not create the block purchase invoice.' }));
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={t('sell.title', { defaultValue: 'Sell hour block' })}
      id="sell-hour-block-dialog"
      data-automation-id="sell-hour-block-dialog"
      footer={
        <FormActions
          id="sell-hour-block"
          cancelId="hb-cancel"
          saveId="hb-sell-submit"
          mode="create"
          isSaving={submitting}
          onCancel={handleClose}
          form="sell-hour-block-form"
        />
      }
    >
      <Form id="sell-hour-block-form" onSubmit={() => void handleSubmit()} error={error}>
        {servicesLoading ? (
          <Skeleton className="h-control w-full" />
        ) : (
          <FormField
            label={t('sell.serviceLabel', { defaultValue: 'Service' })}
            required
            error={!selectedServiceId ? t('sell.serviceRequired', { defaultValue: 'Select a service.' }) : null}
          >
            <SearchableSelect
              id="hb-service"
              options={serviceOptions}
              value={selectedServiceId}
              onChange={setSelectedServiceId}
              placeholder={t('sell.servicePlaceholder', { defaultValue: 'Select a service' })}
              searchPlaceholder={t('sell.serviceSearchPlaceholder', { defaultValue: 'Search services...' })}
              emptyMessage={t('sell.serviceNoResults', { defaultValue: 'No services found' })}
              dropdownMode="overlay"
            />
          </FormField>
        )}

        <FormRow>
          <FormField
            label={t('sell.hoursLabel', { defaultValue: 'Hours' })}
            required
            error={(!Number.isFinite(Number(hours)) || Number(hours) <= 0)
              ? t('sell.hoursRequired', { defaultValue: 'Enter the number of hours.' })
              : null}
          >
            <NumericInput
              id="hb-hours"
              precision={1}
              value={hours === '' ? undefined : Number(hours)}
              onChange={(value) => setHours(value === undefined ? '' : String(value))}
            />
          </FormField>
          <FormField
            label={t('sell.rateLabel', { defaultValue: 'Rate per hour ({{currency}})', currency: currencyCode })}
            required
            error={(!Number.isFinite(Number(rate)) || Number(rate) < 0)
              ? t('sell.rateRequired', { defaultValue: 'Enter a valid rate.' })
              : null}
          >
            <CurrencyInput
              id="hb-rate"
              currencyCode={currencyCode}
              value={rate === '' ? undefined : Number(rate)}
              onChange={(value) => setRate(value === undefined ? '' : String(value))}
              disabled={!selectedServiceId}
            />
          </FormField>
        </FormRow>

        <FormField label={t('sell.expirationLabel', { defaultValue: 'Expiration' })}>
          <DatePicker
            id="hb-expiration"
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
                    id={`hb-scope-service-${service.service_id}`}
                    checked={scopeServiceIds.has(service.service_id)}
                    onChange={() => toggleScope(service.service_id)}
                  />
                </FormField>
              ))
            )}
          </div>
        </FormField>

        <FormField label={t('sell.notesLabel', { defaultValue: 'Notes' })}>
          <TextArea id="hb-notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
        </FormField>

        <div className="flex items-center justify-between rounded-md bg-[rgb(var(--color-border-100))] px-3 py-2">
          <span className="text-sm text-[rgb(var(--color-text-500))]">{t('sell.totalLabel', { defaultValue: 'Total' })}</span>
          <span className="text-base font-semibold tabular-nums text-[rgb(var(--color-text-900))]">
            {formatCurrencyFromMinorUnits(total, undefined, currencyCode)}
          </span>
        </div>

        {coverage.length > 0 && (
          <HourBlockCoverageNotice coverage={coverage} unscoped={coverageUnscoped} variant="alert" openLinksInNewTab />
        )}
      </Form>
    </Dialog>
  );
}
