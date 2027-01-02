'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Label } from '@alga-psa/ui/components/Label';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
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
    if (!selectedServiceId) {
      setError(t('sell.serviceRequired', { defaultValue: 'Select a service.' }));
      return;
    }
    const hoursNumber = Number(hours);
    if (!Number.isFinite(hoursNumber) || hoursNumber <= 0) {
      setError(t('sell.hoursRequired', { defaultValue: 'Enter the number of hours.' }));
      return;
    }
    if (!reason.trim()) {
      setError(t('grant.reasonRequired', { defaultValue: 'A reason is required.' }));
      return;
    }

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
      setSubmitting(false);
    }
  };

  return (
    <Dialog isOpen={isOpen} onClose={handleClose} title={t('grant.title', { defaultValue: 'Grant hour block' })} id="grant-hour-block-dialog" data-automation-id="grant-hour-block-dialog">
      <DialogContent>
        <div className="space-y-field">
          {servicesLoading ? (
            <Skeleton className="h-control w-full" />
          ) : (
            <div className="space-y-label">
              <Label htmlFor="hb-grant-service">{t('sell.serviceLabel', { defaultValue: 'Service' })}</Label>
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
            </div>
          )}

          <div className="grid grid-cols-2 gap-field">
            <div className="space-y-label">
              <Label htmlFor="hb-grant-hours">{t('sell.hoursLabel', { defaultValue: 'Hours' })}</Label>
              <NumericInput
                id="hb-grant-hours"
                min={0}
                step={0.5}
                value={textToNumber(hours)}
                onChange={(value) => setHours(numberToText(value))}
              />
            </div>
            <div className="space-y-label">
              <Label htmlFor="hb-grant-rate">{t('sell.rateLabel', { defaultValue: 'Rate per hour ({{currency}})', currency: currencyCode })}</Label>
              <CurrencyInput
                id="hb-grant-rate"
                disabled={!selectedServiceId}
                currencyCode={currencyCode}
                min={0}
                value={textToNumber(rate)}
                onChange={(value) => setRate(numberToText(value))}
              />
            </div>
          </div>

          <div className="space-y-label">
            <Label htmlFor="hb-grant-expiration">{t('sell.expirationLabel', { defaultValue: 'Expiration (optional)' })}</Label>
            <DatePicker
              id="hb-grant-expiration"
              clearable
              value={expirationDate}
              onChange={setExpirationDate}
              minDate={new Date()}
            />
          </div>

          <div className="space-y-label">
            <Label>{t('sell.scopeLabel', { defaultValue: 'Scope — services this block covers (empty = all labor)' })}</Label>
            <div className="max-h-40 space-y-fact overflow-y-auto rounded-md border border-[rgb(var(--color-border-100))] p-inset">
              {services.length === 0 ? (
                <p className="text-sm text-[rgb(var(--color-text-500))]">{t('sell.noServices', { defaultValue: 'No services available' })}</p>
              ) : (
                services.map((service) => (
                  <label key={service.service_id} className="flex cursor-pointer items-center gap-toolbar text-sm">
                    <Checkbox
                      id={`grant-hour-block-scope-${service.service_id}`}
                      checked={scopeServiceIds.has(service.service_id)}
                      onChange={() => toggleScope(service.service_id)}
                    />
                    <span className="text-[rgb(var(--color-text-900))]">{service.service_name}</span>
                  </label>
                ))
              )}
            </div>
          </div>

          <div className="space-y-label">
            <Label htmlFor="hb-grant-reason">{t('grant.reasonLabel', { defaultValue: 'Reason' })}</Label>
            <TextArea id="hb-grant-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder={t('grant.reasonPlaceholder', { defaultValue: 'Why are these hours being granted?' })} />
          </div>

          {coverage.length > 0 && (
            <HourBlockCoverageNotice coverage={coverage} unscoped={coverageUnscoped} variant="alert" openLinksInNewTab />
          )}

          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" id="hb-cancel" onClick={handleClose}>{t('actions.cancel', { defaultValue: 'Cancel' })}</Button>
          <Button id="hb-grant-submit" onClick={handleSubmit} disabled={submitting}>
            {t('grant.submit', { defaultValue: 'Grant block' })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
