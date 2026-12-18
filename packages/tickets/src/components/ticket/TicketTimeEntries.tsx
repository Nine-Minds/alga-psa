'use client';

import React, { use, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, ChevronDown, ChevronRight, EyeOff, Pencil, Trash2 } from 'lucide-react';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { useContentCardVariant } from '@alga-psa/ui/components';
import { useSchedulingCallbacks } from '@alga-psa/ui/context';
import { formatMinutesAsHoursAndMinutes, getUserTimeZone, workedMinutes } from '@alga-psa/core';
import { formatTicketDateTime } from '../../lib/ticketDateTimeFormat';
import { ViaPrincipalLabel } from '@enterprise/components/service-principals/ViaPrincipalLabel';
import { useTicketDataSource } from './TicketDataSourceContext';
import type {
  TicketTimeEntriesSummary,
  TicketTimeEntrySummaryEntry,
} from '@alga-psa/types';

interface TicketTimeEntriesProps {
  id?: string;
  ticketId: string;
  currentUserId: string;
  showWeekday?: boolean;
  /**
   * Increment this value to force the panel to re-fetch (e.g. after a new entry is saved).
   */
  refreshKey?: number;
  /**
   * Other users' entries can offer audited corrections, never deletion.
   */
  onEditEntry?: (entry: TicketTimeEntrySummaryEntry) => void;
  onDeleteEntry?: (entry: TicketTimeEntrySummaryEntry) => void;
  /** Brings the comment an entry was logged with into view. */
  onOpenSourceComment?: (commentId: string) => void;
  /**
   * Server-started summary promise, SHARED with TimeLoggedSummary (one query,
   * two consumers). Resolved via React use(); skips the mount fetch.
   */
  initialSummary?: Promise<TicketTimeEntriesSummary | null>;
}

const APPROVAL_STATUS_LABEL_KEYS: Record<string, string> = {
  DRAFT: 'timeEntries.statusDraft',
  SUBMITTED: 'timeEntries.statusSubmitted',
  APPROVED: 'timeEntries.statusApproved',
  CHANGES_REQUESTED: 'timeEntries.statusChangesRequested',
};

const APPROVAL_STATUS_FALLBACK: Record<string, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes Requested',
};

const APPROVAL_STATUS_BADGE_VARIANT: Record<string, BadgeVariant> = {
  DRAFT: 'default-muted',
  SUBMITTED: 'secondary',
  APPROVED: 'success',
  CHANGES_REQUESTED: 'warning',
};

const TicketTimeEntries: React.FC<TicketTimeEntriesProps> = ({
  id,
  ticketId,
  currentUserId,
  showWeekday = false,
  refreshKey = 0,
  onEditEntry,
  onDeleteEntry,
  onOpenSourceComment,
  initialSummary,
}) => {
  const { t } = useTranslation('features/tickets');
  // Inside the Grid layout's "Time logged" tile the tile header already names
  // the section, so this panel renders as quiet rows instead of a second header.
  const isBento = useContentCardVariant() === 'bento';
  const { fetchTimeEntriesForTicket: fetchNativeTimeEntries } = useSchedulingCallbacks();
  const fetchTimeEntriesForTicket = useTicketDataSource().time.fetchTimeEntries ?? fetchNativeTimeEntries;
  const initialData = initialSummary ? use(initialSummary) : null;
  const [summary, setSummary] = useState<TicketTimeEntriesSummary | null>(initialData);
  const [loading, setLoading] = useState(!initialSummary);
  const [error, setError] = useState<string | null>(null);
  const skipFirstFetch = useRef(Boolean(initialSummary));
  const [showMine, setShowMine] = useState(true);
  const [showOthers, setShowOthers] = useState(false);
  const userTimeZone = useMemo(() => getUserTimeZone(), []);
  const durationLabels = useMemo(
    () => ({
      hr: t('timeEntries.duration.hr', 'hr'),
      hrs: t('timeEntries.duration.hrs', 'hrs'),
      min: t('timeEntries.duration.min', 'min'),
    }),
    [t],
  );

  useEffect(() => {
    if (skipFirstFetch.current) {
      skipFirstFetch.current = false;
      return;
    }
    let cancelled = false;
    if (!ticketId) {
      setSummary(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    fetchTimeEntriesForTicket(ticketId)
      .then((result) => {
        if (cancelled) return;
        setSummary(result);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [ticketId, refreshKey, fetchTimeEntriesForTicket]);

  const myEntries = useMemo(
    () => (summary?.entries ?? []).filter((entry) => entry.user_id === currentUserId),
    [summary?.entries, currentUserId],
  );
  const otherEntries = useMemo(
    () => (summary?.entries ?? []).filter((entry) => entry.user_id !== currentUserId),
    [summary?.entries, currentUserId],
  );

  if (loading) {
    return (
      <div
        {...withDataAutomationId({ id: `${id}-time-entries-loading` })}
        className="text-sm text-muted-foreground py-2"
      >
        {t('timeEntries.loading', 'Loading time entries…')}
      </div>
    );
  }

  if (error) {
    return (
      <div
        {...withDataAutomationId({ id: `${id}-time-entries-error` })}
        className="text-sm text-red-600 py-2"
      >
        {t('timeEntries.loadError', 'Could not load time entries')}
      </div>
    );
  }

  if (!summary) {
    return null;
  }

  const hasAnyEntries =
    summary.ownEntryCount > 0 || summary.othersEntryCount > 0;

  return (
    <div
      {...withDataAutomationId({ id: `${id}-time-entries` })}
      className={
        isBento
          ? 'border-t border-[rgb(var(--color-border-100))] pt-3 space-y-2'
          : 'border-t pt-4 space-y-3'
      }
    >
      <div className="flex items-center justify-between">
        <h3
          className={
            isBento
              ? 'text-sm text-[rgb(var(--color-text-500))]'
              : 'text-sm font-medium flex items-center gap-2'
          }
        >
          {!isBento && <Clock className="w-4 h-4 text-[rgb(var(--color-text-700))]" />}
          {isBento ? t('timeEntries.titleShort', 'Logged') : t('timeEntries.title', 'Logged Time')}
        </h3>
        <span
          {...withDataAutomationId({ id: `${id}-time-entries-total` })}
          className={
            isBento
              ? 'text-sm font-medium text-[rgb(var(--color-text-800))]'
              : 'text-sm font-semibold text-[rgb(var(--color-text-900))]'
          }
        >
          {formatMinutesAsHoursAndMinutes(summary.totalMinutes, durationLabels)}
        </span>
      </div>

      {!hasAnyEntries && (
        <p
          {...withDataAutomationId({ id: `${id}-time-entries-empty` })}
          className={isBento ? 'text-sm text-[rgb(var(--color-text-400))]' : 'text-sm text-muted-foreground'}
        >
          {isBento
            ? t('timeEntries.emptyShort', 'No time logged yet')
            : t('timeEntries.empty', 'No time has been logged on this ticket yet.')}
        </p>
      )}

      {summary.ownEntryCount > 0 && (
        <div {...withDataAutomationId({ id: `${id}-time-entries-mine` })}>
          <button
            {...withDataAutomationId({ id: `${id}-time-entries-mine-toggle` })}
            type="button"
            className="w-full flex items-center justify-between text-sm font-medium text-[rgb(var(--color-text-800))] hover:text-[rgb(var(--color-text-900))]"
            onClick={() => setShowMine((value) => !value)}
            aria-expanded={showMine}
          >
            <span className="flex items-center gap-1">
              {showMine ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
              {t('timeEntries.myEntries', 'My entries')}{' '}
              <span className="text-muted-foreground">({summary.ownEntryCount})</span>
            </span>
            <span className="text-muted-foreground">
              {formatMinutesAsHoursAndMinutes(summary.ownTotalMinutes, durationLabels)}
            </span>
          </button>

          {showMine && (
            <ul className="mt-2 space-y-2">
              {myEntries.map((entry) => (
                <TimeEntryRow
                  key={entry.entry_id}
                  id={`${id}-mine-${entry.entry_id}`}
                  entry={entry}
                  showWeekday={showWeekday}
                  timeZone={userTimeZone}
                  showUserName={false}
                  durationLabels={durationLabels}
                  onEdit={onEditEntry}
                  onDelete={onDeleteEntry}
                  onOpenSourceComment={onOpenSourceComment}
                />
              ))}
            </ul>
          )}
        </div>
      )}

      {summary.othersVisibleCount > 0 && (
        <div {...withDataAutomationId({ id: `${id}-time-entries-others` })}>
          <button
            {...withDataAutomationId({ id: `${id}-time-entries-others-toggle` })}
            type="button"
            className="w-full flex items-center justify-between text-sm font-medium text-[rgb(var(--color-text-800))] hover:text-[rgb(var(--color-text-900))]"
            onClick={() => setShowOthers((value) => !value)}
            aria-expanded={showOthers}
          >
            <span className="flex items-center gap-1">
              {showOthers ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
              {t('timeEntries.otherTeam', 'Other team members')}{' '}
              <span className="text-muted-foreground">({summary.othersVisibleCount})</span>
            </span>
            <span className="text-muted-foreground">
              {formatMinutesAsHoursAndMinutes(summary.othersVisibleMinutes, durationLabels)}
            </span>
          </button>

          {showOthers && (
            <ul className="mt-2 space-y-2">
              {otherEntries.map((entry) => (
                <TimeEntryRow
                  key={entry.entry_id}
                  id={`${id}-other-${entry.entry_id}`}
                  entry={entry}
                  showWeekday={showWeekday}
                  timeZone={userTimeZone}
                  showUserName
                  durationLabels={durationLabels}
                  onEdit={onEditEntry}
                  onOpenSourceComment={onOpenSourceComment}
                />
              ))}
            </ul>
          )}
        </div>
      )}

      {summary.othersHiddenCount > 0 && (
        <div
          {...withDataAutomationId({ id: `${id}-time-entries-others-anonymized` })}
          className="rounded-md border border-dashed border-[rgb(var(--color-border-300))] bg-[rgb(var(--color-border-50))] px-3 py-2 text-sm text-muted-foreground flex items-center gap-2"
        >
          <EyeOff className="w-3.5 h-3.5 flex-shrink-0" />
          <span>
            {t(
              'timeEntries.othersAnonymized',
              '{{count}} entries by other team members ({{duration}})',
              {
                count: summary.othersHiddenCount,
                duration: formatMinutesAsHoursAndMinutes(summary.othersHiddenMinutes, durationLabels),
              },
            )}
          </span>
        </div>
      )}
    </div>
  );
};

interface TimeEntryRowProps {
  id?: string;
  entry: TicketTimeEntrySummaryEntry;
  showWeekday: boolean;
  timeZone: string;
  showUserName: boolean;
  durationLabels?: { hr?: string; hrs?: string; min?: string };
  onEdit?: (entry: TicketTimeEntrySummaryEntry) => void;
  onDelete?: (entry: TicketTimeEntrySummaryEntry) => void;
  onOpenSourceComment?: (commentId: string) => void;
}

const TimeEntryRow: React.FC<TimeEntryRowProps> = ({
  id,
  entry,
  showWeekday,
  timeZone,
  showUserName,
  durationLabels,
  onEdit,
  onDelete,
  onOpenSourceComment,
}) => {
  const { t } = useTranslation('features/tickets');
  const { locale, dateFormat } = useFormatters();
  const startLabel = useMemo(() => {
    try {
      return formatTicketDateTime(entry.start_time, locale, timeZone, dateFormat, showWeekday);
    } catch {
      return entry.start_time;
    }
  }, [entry.start_time, timeZone, dateFormat, showWeekday, locale]);

  const statusKey = entry.approval_status ?? 'DRAFT';
  const statusLabel = t(
    APPROVAL_STATUS_LABEL_KEYS[statusKey] ?? 'timeEntries.statusUnknown',
    APPROVAL_STATUS_FALLBACK[statusKey] ?? statusKey,
  );
  const canEdit = Boolean(onEdit) && (entry.is_own
    ? statusKey === 'DRAFT' || statusKey === 'CHANGES_REQUESTED'
    : entry.can_correct === true);
  const editLabel = entry.is_own ? t('timeEntries.edit', 'Edit time entry') : t('timeEntries.correct', 'Correct time entry');
  const canDelete = entry.is_own && Boolean(onDelete) && (statusKey === 'DRAFT' || statusKey === 'CHANGES_REQUESTED');
  // Billability is the persisted billing value, independent of worked duration.
  const isBillable = entry.billable_duration > 0;

  return (
    <li
      {...withDataAutomationId({ id })}
      className="text-sm rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] px-3 py-2 space-y-1"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[rgb(var(--color-text-900))]">
          {showUserName
            ? entry.user_name || t('timeEntries.unknownUser', 'Unknown user')
            : startLabel}
          {entry.via_principal_name && (
            <>
              {' '}
              <ViaPrincipalLabel principalName={entry.via_principal_name} />
            </>
          )}
        </span>
        <div className="flex items-center gap-2">
          {canEdit && (
            <button
              {...withDataAutomationId({ id: `${id}-edit` })}
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onEdit?.(entry);
              }}
              className="p-1 rounded hover:bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))]"
              aria-label={editLabel}
              title={editLabel}
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
          )}
          {canDelete && (
            <button
              {...withDataAutomationId({ id: `${id}-delete` })}
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onDelete?.(entry);
              }}
              className="p-1 rounded hover:bg-red-50 text-[rgb(var(--color-text-600))] hover:text-red-600"
              aria-label={t('timeEntries.delete', 'Delete time entry')}
              title={t('timeEntries.delete', 'Delete time entry')}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
          <Badge variant={isBillable ? 'success' : 'default-muted'} size="sm">
            {isBillable
              ? t('timeEntries.billable', 'Billable')
              : t('timeEntries.nonBillable', 'Non-billable')}
          </Badge>
          <span className="font-semibold text-[rgb(var(--color-text-800))]">
            {formatMinutesAsHoursAndMinutes(workedMinutes(entry), durationLabels)}
          </span>
        </div>
      </div>
      {showUserName && (
        <div className="text-xs text-muted-foreground">{startLabel}</div>
      )}
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">
          {entry.service_name || t('timeEntries.noService', 'No service')}
        </span>
        <Badge
          variant={APPROVAL_STATUS_BADGE_VARIANT[statusKey] ?? 'outline'}
          size="sm"
        >
          {statusLabel}
        </Badge>
      </div>
      {entry.notes && (
        <div className="text-xs text-[rgb(var(--color-text-700))] line-clamp-2 whitespace-pre-wrap">
          {entry.notes}
        </div>
      )}
      {entry.source_comment_id && onOpenSourceComment && (
        <Button
          id={`${id}-comment-link`}
          variant="link"
          onClick={() => onOpenSourceComment(entry.source_comment_id!)}
          className="h-auto p-0 text-xs font-medium text-[rgb(var(--color-primary-600))]"
        >
          {t('timeEntries.fromComment', 'From comment')}
        </Button>
      )}
    </li>
  );
};

export default TicketTimeEntries;
