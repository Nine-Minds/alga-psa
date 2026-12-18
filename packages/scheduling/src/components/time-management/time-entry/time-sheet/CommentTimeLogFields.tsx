'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { useStopwatch, useStopwatchElapsedMs, type CommentTimeLogFieldsProps } from '@alga-psa/ui/context';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getUserTimeZone } from '@alga-psa/core';
import { fetchServicesForTimeEntry } from '../../../../actions/timeEntryServices';
import { resolveDefaultTicketTimeEntryService } from '../../../../actions/timeEntryServiceDefaults';
import { getTimeEntryUserTimeZone } from '../../../../actions/timePeriodsActions';
import { toEntryPlan } from '../../../../lib/stopwatch/stopwatchMath';
import { workDateInTimeZone, zonedWorkDayCalendar } from '../../../../lib/timeEntryPeriodSelection';
import { TimeEntryDurationFields, parseDurationInputValue } from './TimeEntryDurationFields';
import { TimeEntryServiceSelect } from './TimeEntryServiceSelect';
import type { Service } from './types';

const MINUTE_MS = 60_000;

/**
 * The time entry fields of the ticket comment composer: the time entry form's own duration, billable
 * and service inputs in one row. Mounted only once the author asks to log time, so a plain comment
 * loads nothing. The server repeats every check and picks the date, sheet and contract line.
 */
export function CommentTimeLogFields({ idPrefix, ticketId, onChange, disabled, stopwatchSession }: CommentTimeLogFieldsProps) {
  const { t } = useTranslation('msp/time-entry');
  const { serverOffsetMs } = useStopwatch();
  // Re-renders each second while the stopwatch runs, so an untouched duration keeps up with it.
  useStopwatchElapsedMs();

  const [services, setServices] = useState<Service[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [defaultServiceId, setDefaultServiceId] = useState<string | null>(null);
  const [pickedServiceId, setPickedServiceId] = useState<string | null>(null);
  const [timeZone, setTimeZone] = useState(getUserTimeZone);
  const [typedMinutes, setTypedMinutes] = useState<number | null>(null);
  const [isBillable, setIsBillable] = useState(true);

  const sessionId = stopwatchSession?.session_id ?? null;
  // A duration typed for one source does not carry over to another: when the session is logged
  // elsewhere, its minutes must not be posted again as a plain entry.
  useEffect(() => { setTypedMinutes(null); }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const [serviceList, resolved, zone] = await Promise.all([
        fetchServicesForTimeEntry('ticket'),
        resolveDefaultTicketTimeEntryService({ workItemId: ticketId, workItemType: 'ticket' }),
        getTimeEntryUserTimeZone(),
      ]);
      if (cancelled) return;
      if (isActionMessageError(serviceList) || isActionPermissionError(serviceList)) {
        setLoadError(getErrorMessage(serviceList));
        return;
      }
      setServices(serviceList);
      if ('serviceId' in resolved) setDefaultServiceId(resolved.serviceId);
      if (typeof zone === 'string') setTimeZone(zone);
    };
    load().catch((error) => {
      console.error('Failed to load time entry fields for the comment composer:', error);
      if (!cancelled) setLoadError(t('timeEntryForm.validation.servicesLoadFailed', { defaultValue: 'Services could not be loaded. Close this and try again.' }));
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticketId]);

  const nowMs = Date.now() + serverOffsetMs;
  const plan = stopwatchSession ? toEntryPlan(stopwatchSession.segments, nowMs, zonedWorkDayCalendar(timeZone)) : null;
  // Over several work days one duration cannot say which day it belongs to; the server logs each day.
  const spansDays = (plan?.length ?? 0) > 1;
  const stopwatchMinutes = plan?.reduce((sum, day) => sum + day.minutes, 0) ?? 0;
  const durationMinutes = spansDays ? stopwatchMinutes : typedMinutes ?? stopwatchMinutes;

  const offered = (id: string | null | undefined) => (services?.some((service) => service.id === id) ? id : null) ?? null;
  const serviceId = pickedServiceId ?? offered(stopwatchSession?.service_id) ?? offered(defaultServiceId);

  const crossesMidnight = useMemo(() => {
    if (spansDays || durationMinutes < 1) return false;
    const end = plan ? plan[0].start.getTime() + durationMinutes * MINUTE_MS : Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
    return workDateInTimeZone(new Date(end - durationMinutes * MINUTE_MS), timeZone) !== workDateInTimeZone(new Date(end), timeZone);
  }, [spansDays, durationMinutes, plan, nowMs, timeZone]);

  const isValid = durationMinutes >= 1 && !crossesMidnight && Boolean(serviceId);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    onChangeRef.current({
      value: { durationMinutes, serviceId, isBillable, ...(sessionId ? { stopwatchSessionId: sessionId } : {}) },
      isValid,
    });
  }, [durationMinutes, serviceId, isBillable, sessionId, isValid]);

  const handleDurationChange = (type: 'hours' | 'minutes', raw: string) => {
    const parsed = parseDurationInputValue(raw);
    const hours = type === 'hours' ? parsed : Math.floor(durationMinutes / 60);
    const minutes = type === 'minutes' ? Math.min(59, parsed) : durationMinutes % 60;
    setTypedMinutes(hours * 60 + minutes);
  };

  const error = loadError
    ?? (crossesMidnight
      ? t('timeEntryForm.validation.durationSameDay', { defaultValue: 'Duration must end on the same day' })
      : typedMinutes === 0 && !spansDays
        ? t('timeEntryForm.validation.durationMinimum', { defaultValue: 'Duration must be at least 1 minute' })
        : services && !serviceId && durationMinutes > 0
          ? t('timeEntryForm.validation.serviceRequired', { defaultValue: 'Service is required for time entries' })
          : null);

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-3">
        <TimeEntryDurationFields
          hoursId={`${idPrefix}-duration-hours`}
          minutesId={`${idPrefix}-duration-minutes`}
          hours={Math.floor(durationMinutes / 60)}
          minutes={durationMinutes % 60}
          onDurationChange={handleDurationChange}
          disabled={disabled || spansDays}
          billable={{
            id: `${idPrefix}-billable`,
            checked: isBillable,
            disabled,
            onCheckedChange: setIsBillable,
          }}
        />
        <div className="flex items-center gap-2">
          <Label htmlFor={`${idPrefix}-service`}>
            {t('timeEntryForm.labels.service', { defaultValue: 'Service' })} <span className="text-destructive">*</span>
          </Label>
          <TimeEntryServiceSelect
            id={`${idPrefix}-service`}
            services={services ?? []}
            value={serviceId}
            onChange={setPickedServiceId}
            disabled={disabled || !services}
            className="!w-64"
          />
        </div>
      </div>
      {error && (
        <p id={`${idPrefix}-error`} role="alert" className="text-sm text-destructive">{error}</p>
      )}
    </div>
  );
}
