'use client';

import React, { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { useStopwatch, useStopwatchElapsedMs, type CommentTimeLogFieldDraft, type CommentTimeLogFieldsProps } from '@alga-psa/ui/context';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { TimePicker } from '@alga-psa/ui/components/TimePicker';
import { getUserTimeZone } from '@alga-psa/core';
import { fetchServicesForTimeEntry } from '../../../../actions/timeEntryServices';
import { resolveDefaultTicketTimeEntryService } from '../../../../actions/timeEntryServiceDefaults';
import { getTimeEntryUserTimeZone } from '../../../../actions/timePeriodsActions';
import { toEntryPlan } from '../../../../lib/stopwatch/stopwatchMath';
import { NO_COMMENT_TIME_EDITS, editCommentTime, resolveCommentTimeRange } from '../../../../lib/commentTimeRange';
import { formatZonedTime, instantAtZonedTime, workDateInTimeZone, zonedWorkDayCalendar } from '../../../../lib/timeEntryPeriodSelection';
import { TimeEntryDurationFields, parseDurationInputValue } from './TimeEntryDurationFields';
import { TimeEntryServiceSelect } from './TimeEntryServiceSelect';
import type { Service } from './types';

const MINUTE_MS = 60_000;
/** How often the shown times catch up with the clock while the fields are open. */
const REFRESH_MS = 5_000;

/**
 * The time entry fields of the ticket comment composer: the time entry form's own start, end, duration,
 * billable and service inputs. Mounted only once the author asks to log time, so a plain comment loads
 * nothing. The entry ends now unless the author says otherwise. The server repeats every check and
 * picks the sheet and contract line.
 */
export function CommentTimeLogFields({
  idPrefix, ticketId, onChange, fields, onFieldsChange, draft, disabled, stopwatchSession, getSuggestedMinutes,
}: CommentTimeLogFieldsProps) {
  const { t } = useTranslation('msp/time-entry');
  const { formatDate } = useFormatters();
  const { serverOffsetMs } = useStopwatch();
  // Re-renders each second while the stopwatch runs, so an untouched duration keeps up with it.
  useStopwatchElapsedMs();
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const interval = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(interval);
  }, []);

  const [services, setServices] = useState<Service[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [defaultServiceId, setDefaultServiceId] = useState<string | null>(null);
  const [timeZone, setTimeZone] = useState(() => draft?.timeZone ?? getUserTimeZone());
  const sessionId = stopwatchSession?.session_id ?? null;
  // If the session was logged elsewhere, don't reuse its edited times or suggest them again.
  const currentFields = useMemo<CommentTimeLogFieldDraft>(() => fields?.stopwatchSessionId === sessionId ? fields : {
    edits: NO_COMMENT_TIME_EDITS,
    pickedServiceId: fields?.pickedServiceId ?? null,
    isBillable: fields?.isBillable ?? true,
    stopwatchSessionId: sessionId,
    hadStopwatchSession: sessionId !== null || Boolean(fields?.hadStopwatchSession),
  }, [fields, sessionId]);
  const { edits, pickedServiceId, isBillable, hadStopwatchSession } = currentFields;
  const changeFields = (change: Partial<CommentTimeLogFieldDraft>) => onFieldsChange({ ...currentFields, ...change });
  useLayoutEffect(() => {
    if (currentFields !== fields) onFieldsChange(currentFields);
  }, [currentFields, fields, onFieldsChange]);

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
  const currentMinute = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  const workDate = workDateInTimeZone(new Date(plan ? plan[0].start : currentMinute), timeZone);
  const defaults = {
    start: plan ? plan[0].start.getTime() : null,
    end: plan ? plan[0].end.getTime() : currentMinute,
    minutes: plan || hadStopwatchSession ? 0 : getSuggestedMinutes?.() ?? 0,
    dayStart: instantAtZonedTime(workDate, '00:00', timeZone).getTime(),
  };
  const range = resolveCommentTimeRange(edits, defaults);
  const durationMinutes = spansDays ? plan!.reduce((sum, day) => sum + day.minutes, 0) : range.minutes;
  const shownMinutes = Math.max(0, durationMinutes);
  const isEdited = edits.start !== null || edits.end !== null || edits.minutes !== null;
  const isSuggested = !isEdited && defaults.minutes > 0;
  const startTime = spansDays ? null : new Date(range.start).toISOString();

  const offered = (id: string | null | undefined) => (services?.some((service) => service.id === id) ? id : null) ?? null;
  const retainedDraft = draft && (draft.value.stopwatchSessionId ?? null) === sessionId ? draft : undefined;
  const serviceId = services
    ? offered(pickedServiceId ?? stopwatchSession?.service_id) ?? (pickedServiceId ? null : offered(defaultServiceId))
    : loadError ? null : retainedDraft?.value.serviceId ?? null;

  const crossesMidnight = !spansDays && durationMinutes >= 1
    && workDateInTimeZone(new Date(range.start), timeZone) !== workDateInTimeZone(new Date(range.end), timeZone);
  const isValid = durationMinutes >= 1 && !crossesMidnight && Boolean(serviceId);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useLayoutEffect(() => {
    onChangeRef.current({
      value: {
        durationMinutes,
        ...(startTime ? { startTime } : {}),
        serviceId,
        isBillable,
        ...(sessionId ? { stopwatchSessionId: sessionId } : {}),
      },
      isValid,
      isSuggested,
      timeZone,
    });
  }, [durationMinutes, startTime, serviceId, isBillable, sessionId, isValid, isSuggested, timeZone]);

  const handleDurationChange = (type: 'hours' | 'minutes', raw: string) => {
    const parsed = parseDurationInputValue(raw);
    const hours = type === 'hours' ? parsed : Math.floor(shownMinutes / 60);
    const minutes = type === 'minutes' ? Math.min(59, parsed) : shownMinutes % 60;
    changeFields({ edits: editCommentTime(edits, defaults, { minutes: hours * 60 + minutes }) });
  };

  const handleTimeChange = (type: 'start' | 'end', value: string) => {
    if (!value) return;
    changeFields({ edits: editCommentTime(edits, defaults, { [type]: instantAtZonedTime(workDate, value, timeZone).getTime() }) });
  };

  const error = loadError
    ?? (crossesMidnight
      ? t('timeEntryForm.validation.durationSameDay', { defaultValue: 'Duration must end on the same day' })
      : durationMinutes < 0
        ? t('timeEntryForm.validation.startBeforeEnd', { defaultValue: 'Start time must be earlier than end time' })
        : durationMinutes === 0 && isEdited
          ? t('timeEntryForm.validation.durationMinimum', { defaultValue: 'Duration must be at least 1 minute' })
          : services && !serviceId && durationMinutes > 0
            ? t('timeEntryForm.validation.serviceRequired', { defaultValue: 'Service is required for time entries' })
            : null);

  const timeFields = [
    { type: 'start' as const, at: range.start, label: t('timeEntryForm.labels.startTime', { defaultValue: 'Start time' }) },
    { type: 'end' as const, at: range.end, label: t('timeEntryForm.labels.endTime', { defaultValue: 'End time' }) },
  ];

  return (
    <div className="space-y-1">
      {spansDays && (
        <ul id={`${idPrefix}-days`} className="text-sm text-[rgb(var(--color-text-700))]">
          {plan!.map((day) => (
            <li key={day.workDate}>
              {formatDate(day.start, { dateStyle: 'medium', timeStyle: 'short', timeZone })}
              {' – '}
              {formatDate(day.end, { timeStyle: 'short', timeZone })}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {!spansDays && timeFields.map(({ type, at, label }) => (
          <div key={type} className="flex items-center gap-2">
            <Label htmlFor={`${idPrefix}-${type}-time`}>{label}</Label>
            <TimePicker
              id={`${idPrefix}-${type}-time`}
              label={label}
              value={formatZonedTime(new Date(at), timeZone)}
              onChange={(value) => handleTimeChange(type, value)}
              disabled={disabled}
              className="!w-32"
            />
          </div>
        ))}
        <TimeEntryDurationFields
          hoursId={`${idPrefix}-duration-hours`}
          minutesId={`${idPrefix}-duration-minutes`}
          hours={Math.floor(shownMinutes / 60)}
          minutes={shownMinutes % 60}
          onDurationChange={handleDurationChange}
          disabled={disabled || spansDays}
          billable={{
            id: `${idPrefix}-billable`,
            checked: isBillable,
            disabled,
            onCheckedChange: (isBillable) => changeFields({ isBillable }),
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
            onChange={(pickedServiceId) => changeFields({ pickedServiceId })}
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
