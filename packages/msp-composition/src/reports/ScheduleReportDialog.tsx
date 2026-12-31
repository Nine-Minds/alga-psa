'use client';

/**
 * Schedule a report from the hub, or edit the schedule of one.
 *
 * Everything the dialog offers comes from the report's own catalog row: which
 * relative windows it accepts, whether it needs a client, and whether a client's
 * own contacts may be added at all. The recipient list is served by an action
 * that applies the SAME access rule the save applies, so the dialog cannot put
 * someone in front of you that the save would then refuse.
 */

import { FormField } from '@alga-psa/ui/components/FormField';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { SwitchWithLabel } from '@alga-psa/ui/components/SwitchWithLabel';
import { TimePicker } from '@alga-psa/ui/components/TimePicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
// The catalog and the shapes, not the schedulable barrel: the barrel re-exports
// the store and the access rule (both import @alga-psa/db), which a client
// component may not pull into its bundle.
import { findSchedulableReport, permitsContactRecipients } from '@alga-psa/reporting/lib/schedulable/catalog';
import type { ReportSchedule, ScheduleRecurrence } from '@alga-psa/reporting/lib/schedulable/types';
import type { ReportLinkContext } from '@alga-psa/reporting/lib/schedulable/reportLinkContext';
import { RELATIVE_RANGE_LABELS, type RelativeRangeToken } from '@alga-psa/reporting/actions/relativeRange';
import {
  createReportSchedule,
  listReportScheduleFilterOptions,
  listReportScheduleContactOptions,
  listReportScheduleRecipientOptions,
  updateReportSchedule,
} from '@alga-psa/reporting/actions/reportScheduleActions';

interface RecipientOption {
  id: string;
  name: string;
  email: string | null;
}

interface ScheduleReportDialogProps {
  initialContext?: ReportLinkContext;
  isOpen: boolean;
  onClose: () => void;
  reportId: string;
  /** Present when editing; absent when creating. */
  schedule?: ReportSchedule | null;
  onSaved: () => void;
}

const WEEKDAY_KEYS = [
  { value: '1', key: 'scheduledReports.weekday.monday', defaultValue: 'Monday' },
  { value: '2', key: 'scheduledReports.weekday.tuesday', defaultValue: 'Tuesday' },
  { value: '3', key: 'scheduledReports.weekday.wednesday', defaultValue: 'Wednesday' },
  { value: '4', key: 'scheduledReports.weekday.thursday', defaultValue: 'Thursday' },
  { value: '5', key: 'scheduledReports.weekday.friday', defaultValue: 'Friday' },
  { value: '6', key: 'scheduledReports.weekday.saturday', defaultValue: 'Saturday' },
  { value: '7', key: 'scheduledReports.weekday.sunday', defaultValue: 'Sunday' },
];


/** A returned action refusal, as the errorHandling payloads actually shape it. */
function isRefusal(value: unknown): boolean {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export default function ScheduleReportDialog({
  isOpen,
  onClose,
  reportId,
  schedule,
  initialContext,
  onSaved,
}: ScheduleReportDialogProps) {
  const { t } = useTranslation('msp/reports');
  const report = findSchedulableReport(reportId);

  const [name, setName] = useState('');
  const [frequency, setFrequency] = useState<'weekly' | 'monthly'>('weekly');
  const [weekday, setWeekday] = useState('1');
  const [monthDay, setMonthDay] = useState('1');
  const [sendTime, setSendTime] = useState('07:00');
  const [rangeToken, setRangeToken] = useState<RelativeRangeToken | ''>('');
  const [clientId, setClientId] = useState<string | null>(null);
  const [userIds, setUserIds] = useState<string[]>([]);
  const [contactEmails, setContactEmails] = useState<Record<string, string>>({});
  const [contactIds, setContactIds] = useState<string[]>([]);
  const [filterOptions, setFilterOptions] = useState<Record<string, Array<{ value: string; label: string }>>>({});
  const [filters, setFilters] = useState<Record<string, unknown>>({});
  const [pdf, setPdf] = useState(true);
  const [csv, setCsv] = useState(false);
  const [includeLink, setIncludeLink] = useState(true);
  const [userOptions, setUserOptions] = useState<RecipientOption[]>([]);
  const [contactOptions, setContactOptions] = useState<RecipientOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function optionsWithSelection(id: string) {
    const options = filterOptions[id] ?? [];
    const value = filters[id];
    const selected = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    return [...options, ...selected.filter(item => !options.some(option => option.value === item))
      .map(item => ({ value: item, label: t('scheduledReports.filters.unavailable', {
        defaultValue: 'Unavailable option ({{id}})', id: item,
      }) }))];
  }

  const contactsAllowed = report ? permitsContactRecipients(report) : false;

  // Re-seed the form whenever the dialog opens, so an edit never shows the
  // previous schedule's values and a create never shows the last edit's.
  useEffect(() => {
    if (!isOpen || !report) return;
    setError(null);
    setName(
      schedule?.name ??
        t('scheduledReports.defaultName', {
          defaultValue: '{{report}} digest',
          report: t(report.titleKey, { defaultValue: report.titleDefault }),
        }),
    );
    const recurrence = schedule?.recurrence;
    setFrequency(recurrence?.frequency ?? 'weekly');
    setWeekday(recurrence?.frequency === 'weekly' ? String(recurrence.weekday) : '1');
    setMonthDay(recurrence?.frequency === 'monthly' ? String(recurrence.day) : '1');
    setSendTime(schedule?.sendTime ?? '07:00');
    setRangeToken((schedule?.parameters.rangeToken ?? report.rangeTokens[0] ?? '') as RelativeRangeToken | '');
    setClientId(schedule?.parameters.clientId ?? initialContext?.clientId ?? null);
    setUserIds(schedule?.recipients.userIds ?? []);
    setContactEmails(schedule?.recipients.contactEmails ?? {});
    setContactIds(schedule?.recipients.contactIds ?? []);
    setFilters(schedule?.parameters.filters ?? initialContext?.filters ?? {});
    setPdf(schedule?.formats.pdf ?? true);
    setCsv(schedule?.formats.csv ?? false);
    setIncludeLink(schedule?.includeLink ?? true);
  }, [isOpen, reportId, schedule, report, initialContext, t]);

  useEffect(() => {
    if (!isOpen || !report) return;
    let cancelled = false;
    listReportScheduleRecipientOptions(reportId, clientId, schedule?.scheduleId)
      .then((result) => {
        if (cancelled) return;
        if (isRefusal(result)) {
          setUserOptions([]);
          setError(getErrorMessage(result));
          return;
        }
        setUserOptions(
          (result as Array<{ userId: string; name: string; email: string | null }>).map((option) => ({
            id: option.userId,
            name: option.name,
            email: option.email,
          })),
        );
      })
      .catch(() => {
        if (!cancelled) setUserOptions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, reportId, clientId, report, schedule?.scheduleId]);

  useEffect(() => {
    if (!isOpen || !contactsAllowed || !clientId) {
      setContactOptions([]);
      return;
    }
    let cancelled = false;
    listReportScheduleContactOptions(reportId, clientId)
      .then((result) => {
        if (cancelled || isRefusal(result)) return;
        setContactOptions(
          (result as Array<{ contactId: string; name: string; email: string | null }>).map((option) => ({
            id: option.contactId,
            name: option.name,
            email: option.email,
          })),
        );
      })
      .catch(() => {
        if (!cancelled) setContactOptions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, contactsAllowed, clientId, reportId]);

  const monthDayOptions = useMemo(
    () => [
      ...Array.from({ length: 31 }, (_, index) => ({
        value: String(index + 1),
        label: String(index + 1),
      })),
      {
        value: 'last',
        label: t('scheduledReports.monthDay.last', { defaultValue: 'Last day of the month' }),
      },
    ],
    [t],
  );

  useEffect(() => {
    if (!isOpen || !report?.filterFields.some((field) => field.optionSource)) return;
    let active = true;
    setFilterOptions({});
    listReportScheduleFilterOptions(reportId, clientId).then((result) => {
      if (active && !isRefusal(result)) setFilterOptions(result as Record<string, Array<{ value: string; label: string }>>);
    }).catch(() => { if (active) setFilterOptions({}); });
    return () => { active = false; };
  }, [isOpen, reportId, report, clientId]);

  const toggle = useCallback((values: string[], id: string): string[] => {
    return values.includes(id) ? values.filter((value) => value !== id) : [...values, id];
  }, []);

  const handleSave = useCallback(async () => {
    if (!report) return;
    setSaving(true);
    setError(null);
    const recurrence: ScheduleRecurrence =
      frequency === 'weekly'
        ? { frequency: 'weekly', weekday: Number(weekday) }
        : { frequency: 'monthly', day: monthDay === 'last' ? 'last' : Number(monthDay) };

    const payload = {
      reportId,
      name: name.trim(),
      parameters: {
        ...(rangeToken ? { rangeToken } : {}),
        ...(report.perClient && clientId ? { clientId } : {}),
        filters,
      },
      recurrence,
      sendTime,
      formats: { pdf, csv },
      includeLink,
      recipients: { userIds, contactIds, ...(contactIds.length ? { contactEmails } : {}) },
    };

    try {
      const result = schedule
        ? await updateReportSchedule(schedule.scheduleId, payload)
        : await createReportSchedule(payload);
      if (isRefusal(result)) {
        setError(getErrorMessage(result));
        return;
      }
      onSaved();
      onClose();
    } catch {
      setError(t('scheduledReports.errors.saveFailed', { defaultValue: 'The schedule could not be saved.' }));
    } finally {
      setSaving(false);
    }
  }, [
    report,
    reportId,
    schedule,
    name,
    frequency,
    weekday,
    monthDay,
    sendTime,
    rangeToken,
    clientId,
    pdf,
    csv,
    includeLink,
    filters,
    userIds,
    contactIds,
    contactEmails,
    onSaved,
    onClose,
    t,
  ]);

  if (!report) return null;

  const recipientCount = userIds.length + contactIds.length;
  const canSave =
    !saving &&
    name.trim().length > 0 &&
    recipientCount > 0 &&
    (pdf || csv) &&
    (!report.perClient || Boolean(clientId));

  return (
    <Dialog
      id="reports-schedule-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={
        schedule
          ? t('scheduledReports.dialog.editTitle', { defaultValue: 'Edit scheduled report' })
          : t('scheduledReports.dialog.createTitle', { defaultValue: 'Schedule this report' })
      }
      footer={
        <>
          <Button id="reports-schedule-cancel" variant="outline" onClick={onClose} disabled={saving}>
            {t('common:actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button id="reports-schedule-save" onClick={handleSave} disabled={!canSave}>
            {t('scheduledReports.actions.save', { defaultValue: 'Save schedule' })}
          </Button>
        </>
      }
    >
      <DialogContent className="space-y-field">
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('scheduledReports.dialog.description', {
            defaultValue:
              'The report is emailed as an attachment, rendered with your own access to it. Times are in the workspace timezone.',
          })}
        </p>

        <FormField label={t('scheduledReports.fields.name', { defaultValue: 'Schedule name' })}>
          <Input
            id="reports-schedule-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={200}
          />
        </FormField>

        <div className="grid gap-field md:grid-cols-3">
          <FormField label={t('scheduledReports.fields.cadence', { defaultValue: 'Cadence' })}>
            <CustomSelect
            id="reports-schedule-frequency"
            value={frequency}
            onValueChange={(value) => setFrequency(value as 'weekly' | 'monthly')}
            options={[
              { value: 'weekly', label: t('scheduledReports.cadence.weekly', { defaultValue: 'Weekly' }) },
              { value: 'monthly', label: t('scheduledReports.cadence.monthly', { defaultValue: 'Monthly' }) },
            ]}
          />
          </FormField>
          {frequency === 'weekly' ? (
            <FormField label={t('scheduledReports.fields.weekday', { defaultValue: 'Day of the week' })}>
              <CustomSelect
              id="reports-schedule-weekday"
              value={weekday}
              onValueChange={setWeekday}
              options={WEEKDAY_KEYS.map((day) => ({
                value: day.value,
                label: t(day.key, { defaultValue: day.defaultValue }),
              }))}
            />
            </FormField>
          ) : (
            <FormField label={t('scheduledReports.fields.monthDay', { defaultValue: 'Day of the month' })}>
              <CustomSelect
              id="reports-schedule-monthday"
              value={monthDay}
              onValueChange={setMonthDay}
              options={monthDayOptions}
            />
            </FormField>
          )}
          <FormField label={t('scheduledReports.fields.sendTime', { defaultValue: 'Send time' })}>
            <TimePicker id="reports-schedule-time" value={sendTime} onChange={setSendTime} />
          </FormField>
        </div>

        {report.rangeTokens.length > 0 ? (
          <FormField label={t('scheduledReports.fields.range', { defaultValue: 'Period covered' })}>
            <CustomSelect
            id="reports-schedule-range"
            value={rangeToken}
            onValueChange={(value) => setRangeToken(value as RelativeRangeToken)}
            options={report.rangeTokens.map((token) => ({
              value: token,
              label: t(RELATIVE_RANGE_LABELS[token].key, {
                defaultValue: RELATIVE_RANGE_LABELS[token].defaultValue,
              }),
            }))}
          />
          </FormField>
        ) : (
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('scheduledReports.fields.noRange', {
              defaultValue: 'This report covers all active work and takes no date range.',
            })}
          </p>
        )}

        {report.filterFields.map((field) => field.type === 'client' ? (
          <div key={field.id}>
            <FormField label={t(field.labelKey, { defaultValue: field.labelDefault })}>
              <ClientPicker id={`reports-schedule-filter-${field.id}`}
              selectedClientId={typeof filters[field.id] === 'string' ? String(filters[field.id]) : null}
              onSelect={(value) => setFilters((values) => {
                const next = { ...values };
                if (value) next[field.id] = value;
                else delete next[field.id];
                return next;
              })} />
            </FormField>
          </div>
        ) : field.type === 'boolean' ? (
          <FormField key={field.id} layout="inline" label={t(field.labelKey, { defaultValue: field.labelDefault })}>
            <Checkbox id={`reports-schedule-filter-${field.id}`}
            checked={Boolean(filters[field.id])}
            onChange={() => setFilters((values) => ({ ...values, [field.id]: !values[field.id] }))} />
          </FormField>
        ) : (
          <div key={field.id}>
            <Label>{t(field.labelKey, { defaultValue: field.labelDefault })}</Label>
            <div className="max-h-40 space-y-fact overflow-y-auto">
              {optionsWithSelection(field.id).map((option) => (
                <FormField key={option.value} layout="inline" label={option.label}>
                  <Checkbox id={`reports-schedule-filter-${field.id}-${option.value}`}
                  checked={field.type === 'uuidList' ? (filters[field.id] as string[] ?? []).includes(option.value) : filters[field.id] === option.value}
                  onChange={() => setFilters((values) => {
                    const next = { ...values };
                    if (field.type === 'uuidList') next[field.id] = toggle(values[field.id] as string[] ?? [], option.value);
                    else if (values[field.id] === option.value) delete next[field.id];
                    else next[field.id] = option.value;
                    return next;
                  })} />
                </FormField>
              ))}
            </div>
          </div>
        ))}

        {report.perClient ? (
          <FormField label={t('scheduledReports.fields.client', { defaultValue: 'Client' })}>
            <ClientPicker
              id="reports-schedule-client"
              selectedClientId={clientId}
              onSelect={(value) => {
                setError(null);
                setClientId(value);
                // The recipient sets are per client; keep nobody from the old one.
                setUserIds([]);
                setContactIds([]);
                setContactEmails({});
              }}
            />
          </FormField>
        ) : null}

        <div>
          <Label>{t('scheduledReports.fields.internalRecipients', { defaultValue: 'Internal recipients' })}</Label>
          <p className="mb-label text-xs text-[rgb(var(--color-text-500))]">
            {t('scheduledReports.fields.internalRecipientsHint', {
              defaultValue: 'Only users who are allowed to see this report themselves can be added.',
            })}
          </p>
          <div
            id="reports-schedule-users"
            className="max-h-44 space-y-fact overflow-y-auto rounded-md border border-[rgb(var(--color-border-200))] p-2"
          >
            {userOptions.length === 0 ? (
              <p className="p-1 text-sm text-[rgb(var(--color-text-500))]">
                {t('scheduledReports.fields.noEligibleUsers', {
                  defaultValue: 'No user in this workspace is allowed to receive this report.',
                })}
              </p>
            ) : (
              userOptions.map((option) => (
                <FormField key={option.id} layout="inline" label={option.email ? `${option.name} (${option.email})` : option.name}>
                  <Checkbox
                  id={`reports-schedule-user-${option.id}`}
                  checked={userIds.includes(option.id)}
                  onChange={() => setUserIds((values) => toggle(values, option.id))}
                />
                </FormField>
              ))
            )}
          </div>
        </div>

        {contactsAllowed ? (
          <div>
            <Label>{t('scheduledReports.fields.contactRecipients', { defaultValue: 'Client contacts' })}</Label>
            <div
              id="reports-schedule-contacts"
              className="max-h-44 space-y-fact overflow-y-auto rounded-md border border-[rgb(var(--color-border-200))] p-2"
            >
              {contactOptions.length === 0 ? (
                <p className="p-1 text-sm text-[rgb(var(--color-text-500))]">
                  {t('scheduledReports.fields.noContacts', {
                    defaultValue: 'Pick a client to choose contacts.',
                  })}
                </p>
              ) : (
                contactOptions.map((option) => (
                  <FormField key={option.id} layout="inline" label={option.email ? `${option.name} (${option.email})` : option.name}>
                    <Checkbox
                    id={`reports-schedule-contact-${option.id}`}
                    checked={contactIds.includes(option.id)}
                    onChange={() => {
                      setContactIds((values) => toggle(values, option.id));
                      setContactEmails((values) => ({ ...values, [option.id]: option.email ?? '' }));
                    }}
                  />
                  </FormField>
                ))
              )}
            </div>
          </div>
        ) : (
          <p className="text-xs text-[rgb(var(--color-text-500))]">
            {t('scheduledReports.fields.contactsNotAllowed', {
              defaultValue: 'This report is not shareable with client contacts.',
            })}
          </p>
        )}

        {[
          ...userIds.filter((id) => !userOptions.some((option) => option.id === id)).map((id) => ({ id, kind: 'user' as const })),
          ...contactIds.filter((id) => !contactsAllowed || !contactOptions.some((option) => option.id === id)).map((id) => ({ id, kind: 'contact' as const })),
        ].map(({ id, kind }) => (
          <FormField key={`${kind}-${id}`} layout="inline" label={t('scheduledReports.fields.unavailableRecipient', {
              defaultValue: 'Unavailable recipient ({{id}}) — uncheck to remove', id,
            })}>
            <Checkbox
            id={`reports-schedule-unavailable-${kind}-${id}`}
            checked
            onChange={() => kind === 'user'
              ? setUserIds((values) => values.filter((value) => value !== id))
              : setContactIds((values) => values.filter((value) => value !== id))}
          />
          </FormField>
        ))}

        <div className="space-y-label">
          <FormField layout="inline" label={t('scheduledReports.fields.formats', { defaultValue: 'Attachments' })}>
            <Checkbox
            id="reports-schedule-format-pdf"
            checked={pdf}
            onChange={() => setPdf((value) => !value)}
          />
          </FormField>
          <FormField layout="inline" label={t('scheduledReports.formats.csv', { defaultValue: 'CSV' })}>
            <Checkbox
            id="reports-schedule-format-csv"
            checked={csv}
            onChange={() => setCsv((value) => !value)}
          />
          </FormField>
          <SwitchWithLabel
            id="reports-schedule-include-link"
            label={t('scheduledReports.fields.includeLink', {
              defaultValue: 'Include a link to the live report (internal recipients only)',
            })}
            checked={includeLink}
            onCheckedChange={setIncludeLink}
          />
        </div>

        {error ? (
          <p id="reports-schedule-error" role="alert" className="text-sm text-[rgb(var(--color-destructive))]">
            {error}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
