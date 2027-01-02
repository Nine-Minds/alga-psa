'use client';

import React from 'react';
import { Calendar, CalendarCheck, Phone, CreditCard, Plus } from 'lucide-react';
import { fromZonedTime } from 'date-fns-tz';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { TeamsCallLink, ZoomPhoneCallLink, useCallLinkContext } from '@alga-psa/ui/components/CallLink';
import {
  BentoDateChip,
  BentoRow,
  BentoRowList,
  BentoTile,
  BentoTileEmpty,
  BentoTileEmptyScope,
  TileSkeleton,
  useTileData,
} from '@alga-psa/ui/components/bento';
import {
  type TicketScheduleEntrySummary,
  type TicketInteractionSummary,
  type TicketBillingRollup,
  type TicketAppointmentRequestSummary,
} from '../../../actions/ticketBentoActions';
import { useTicketDataSource, useTicketScreenReadOnly } from '../TicketDataSourceContext';

type FormatDate = (date: Date | string, options?: Intl.DateTimeFormatOptions) => string;

// These run at module scope with no hook to read the app locale from, so it is
// passed in: omitting it would format in the browser's locale, not the app's.
function formatShortDate(iso: string, locale: string): { month: string; day: string } {
  const d = new Date(iso);
  return {
    month: d.toLocaleString(locale, { month: 'short' }),
    day: String(d.getDate()),
  };
}

// Times go through the central formatter: the 12/24h clock belongs to the
// country, not the reading language. The day fallback keeps a NAMED month, so
// its order is the language's grammar and Intl stays in charge there.
function formatTimeRange(startIso: string, endIso: string, formatDate: FormatDate): string {
  const start = new Date(startIso);
  const end = new Date(endIso);
  const sameDay = start.toDateString() === end.toDateString();
  const time = (d: Date) => formatDate(d, { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return `${time(start)} – ${time(end)}`;
  const day = (d: Date) => formatDate(d, { month: 'short', day: 'numeric' });
  return `${day(start)} – ${day(end)}`;
}

/** "Scheduled work" tile — schedule entries linked to this ticket. */
export function ScheduledWorkTile({
  id,
  ticketId,
  refreshKey = 0,
  initialData,
  onSchedule,
  onOpenEntry,
}: {
  id: string;
  ticketId: string;
  refreshKey?: number;
  initialData?: Promise<TicketScheduleEntrySummary[]>;
  /** Opens the scheduler drawer pre-scoped to this ticket. Falls back to a dispatch link when absent. */
  onSchedule?: () => void;
  /** Opens an existing entry for editing; rows are inert when absent. */
  onOpenEntry?: (entryId: string) => void;
}) {
  const { t } = useTranslation('features/tickets');
  const { getTicketScheduleEntries } = useTicketDataSource().tiles;
  // A read-only screen lists scheduled work but offers no way to schedule more (not even the dispatch link).
  const readOnly = useTicketScreenReadOnly();
  const { data, error, loading } = useTileData(
    () => getTicketScheduleEntries(ticketId),
    [ticketId, refreshKey],
    t,
    initialData,
  );

  const upcoming = (data ?? []).filter((entry) => entry.isUpcoming);
  const past = (data ?? []).filter((entry) => !entry.isUpcoming).slice(0, 1);

  return (
    <BentoTile
      id={id}
      title={t('bento.tiles.scheduledWork', 'Scheduled work')}
      icon={<Calendar className="h-4 w-4" />}
      error={error}
      action={
        onSchedule ? (
          <button
            id={`${id}-schedule`}
            type="button"
            aria-label={t('bento.tiles.scheduleTime', 'Schedule time')}
            className="text-[rgb(var(--color-text-400))] hover:text-[rgb(var(--color-text-700))]"
            onClick={onSchedule}
          >
            <Plus className="h-4 w-4" />
          </button>
        ) : undefined
      }
    >
      {loading ? (
        <TileSkeleton id={`${id}-loading`} />
      ) : upcoming.length === 0 && past.length === 0 ? (
        <div>
          <BentoTileEmpty id={`${id}-empty`}>{t('bento.tiles.nothingScheduled', 'Nothing scheduled')}</BentoTileEmpty>
          {readOnly ? null : onSchedule ? (
            <button
              id={`${id}-schedule-link`}
              type="button"
              onClick={onSchedule}
              className="inline-flex items-center gap-toolbar text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline mt-fact"
            >
              <Plus className="h-3 w-3" /> {t('bento.tiles.scheduleTime', 'Schedule time')}
            </button>
          ) : (
            <a
              id={`${id}-schedule-link`}
              href="/msp/technician-dispatch"
              className="inline-flex items-center gap-toolbar text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline mt-fact"
            >
              <Plus className="h-3 w-3" /> {t('bento.tiles.scheduleTime', 'Schedule time')}
            </a>
          )}
        </div>
      ) : (
        <div className="space-y-board-card">
          {[...upcoming.slice(0, 2), ...(upcoming.length === 0 ? past : [])].map((entry) => (
            <ScheduleRow
              key={entry.entryId}
              id={`${id}-entry-${entry.entryId}`}
              entry={entry}
              t={t}
              onOpen={onOpenEntry ? () => onOpenEntry(entry.entryId) : undefined}
            />
          ))}
        </div>
      )}
    </BentoTile>
  );
}

function ScheduleRow({
  id,
  entry,
  t,
  onOpen,
}: {
  id: string;
  entry: TicketScheduleEntrySummary;
  t: (key: string, defaultValue: string) => string;
  onOpen?: () => void;
}) {
  const { locale, formatDate } = useFormatters();
  const date = formatShortDate(entry.scheduledStart, locale);
  const body = (
    <>
      <BentoDateChip month={date.month} day={date.day} />
      <div className="min-w-0 text-left">
        <div className="text-sm font-medium text-[rgb(var(--color-text-800))] truncate">{entry.title || t('bento.tiles.scheduledWork', 'Scheduled work')}</div>
        <div className="text-xs text-[rgb(var(--color-text-500))] truncate">
          {formatTimeRange(entry.scheduledStart, entry.scheduledEnd, formatDate)}
          {entry.assignedUserNames.length > 0 ? ` · ${entry.assignedUserNames.join(', ')}` : ''}
          {!entry.isUpcoming ? ` · ${t('bento.tiles.scheduleDone', 'done')}` : ''}
        </div>
      </div>
    </>
  );
  const rowClass = `flex items-center gap-toolbar ${entry.isUpcoming ? '' : 'opacity-60'}`;

  if (!onOpen) {
    return <div id={id} className={rowClass}>{body}</div>;
  }

  return (
    <button
      id={id}
      type="button"
      onClick={onOpen}
      title={t('bento.tiles.openScheduleEntry', 'Open schedule entry')}
      className={`${rowClass} w-full rounded-md -mx-fact px-fact py-title hover:bg-[rgb(var(--color-border-100))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-primary-400))]`}
    >
      {body}
    </button>
  );
}

function appointmentStatusVariant(status: string): BadgeVariant {
  switch (status) {
    case 'approved':
      return 'success';
    case 'pending':
      return 'warning';
    case 'declined':
    case 'cancelled':
      return 'error';
    default:
      return 'outline';
  }
}

function formatAppointmentDateTime(date: string | null, time: string | null, tz: string | null, formatDate: FormatDate): string | null {
  if (!date || !time) return null;
  try {
    const dt = fromZonedTime(`${date}T${time}:00`, tz || 'UTC');
    if (Number.isNaN(dt.getTime())) return null;
    return formatDate(dt, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch {
    return null;
  }
}

function AppointmentRequestRow({
  id,
  request,
  t,
}: {
  id: string;
  request: TicketAppointmentRequestSummary;
  t: (key: string, defaultValue: string) => string;
}) {
  const { formatDate } = useFormatters();
  const when = formatAppointmentDateTime(request.requestedDate, request.requestedTime, request.requesterTimezone, formatDate);
  const duration = request.requestedDurationMinutes ? formatMinutes(request.requestedDurationMinutes) : null;
  return (
    <BentoRow id={id} align="start" className="justify-between">
      <div className="min-w-0">
        <div className="truncate text-[rgb(var(--color-text-700))]">
          {request.serviceName || t('bento.tiles.appointment', 'Appointment')}
        </div>
        <div className="text-xs text-[rgb(var(--color-text-500))]">
          {when ?? t('bento.tiles.appointmentTimeUnset', 'Time not set')}
          {duration ? ` · ${duration}` : ''}
        </div>
      </div>
      <Badge variant={appointmentStatusVariant(request.status)} size="sm" className="flex-shrink-0">
        {t(`bento.tiles.apptStatus.${request.status}`, request.status)}
      </Badge>
    </BentoRow>
  );
}

/**
 * "Appointment requests" tile — client-requested appointment slots linked to
 * this ticket (pending/approved/declined). Distinct from booked visits in the
 * "Scheduled work" tile. Read-only surface, matching the legacy Entry layout.
 */
export function AppointmentRequestsTile({
  id,
  ticketId,
  refreshKey = 0,
}: {
  id: string;
  ticketId: string;
  refreshKey?: number;
}) {
  const { t } = useTranslation('features/tickets');
  const { getTicketAppointmentRequests } = useTicketDataSource().tiles;
  const { data, error, loading } = useTileData(
    () => getTicketAppointmentRequests(ticketId),
    [ticketId, refreshKey],
    t,
  );

  const requests = data ?? [];

  return (
    <BentoTile
      id={id}
      title={t('bento.tiles.appointmentRequests', 'Appointment requests')}
      icon={<CalendarCheck className="h-4 w-4" />}
      error={error}
    >
      {loading ? (
        <TileSkeleton id={`${id}-loading`} />
      ) : requests.length === 0 ? (
        <BentoTileEmpty id={`${id}-empty`}>{t('bento.tiles.noAppointmentRequests', 'No appointment requests')}</BentoTileEmpty>
      ) : (
        <BentoRowList>
          {requests.map((request) => (
            <AppointmentRequestRow
              key={request.appointmentRequestId}
              id={`${id}-row-${request.appointmentRequestId}`}
              request={request}
              t={t}
            />
          ))}
        </BentoRowList>
      )}
    </BentoTile>
  );
}

/** "Calls and emails" tile — interactions logged against this ticket. */
export function CallsEmailsTile({
  id,
  ticketId,
  refreshKey = 0,
  viewAllHref,
  callPhoneNumber,
  onLogInteraction,
  onInteractionClick,
  initialData,
}: {
  id: string;
  ticketId: string;
  refreshKey?: number;
  viewAllHref?: string;
  callPhoneNumber?: string | null;
  /** When provided, renders a "Log" affordance in the header that opens the quick-add flow. */
  onLogInteraction?: () => void;
  /** Opens the selected interaction in the workspace drawer. */
  onInteractionClick?: (interactionId: string) => void;
  initialData?: Promise<TicketInteractionSummary[]>;
}) {
  const { t } = useTranslation('features/tickets');
  const { teamsPhoneConnected, zoomPhoneConnected } = useCallLinkContext();
  const { getTicketInteractions } = useTicketDataSource().tiles;
  const { data, error, loading } = useTileData(
    () => getTicketInteractions(ticketId, { limit: 5 }),
    [ticketId, refreshKey],
    t,
    initialData,
  );

  const showViewAll = Boolean(viewAllHref && data && data.length > 0);
  const showCall = Boolean((teamsPhoneConnected || zoomPhoneConnected) && callPhoneNumber);

  return (
    <BentoTile
      id={id}
      title={t('bento.tiles.callsAndEmails', 'Calls and emails')}
      icon={<Phone className="h-4 w-4" />}
      error={error}
      action={
        showViewAll || showCall || onLogInteraction ? (
          <div className="flex items-center gap-toolbar">
            {showViewAll ? (
              <a
                id={`${id}-view-all`}
                href={viewAllHref}
                className="text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline"
              >
                {t('bento.tiles.viewAll', 'View all')}
              </a>
            ) : null}
            {showCall && teamsPhoneConnected ? (
              <TeamsCallLink
                id={`${id}-call`}
                phoneNumber={callPhoneNumber}
                callIntent={{ ticketId }}
                className="inline-flex items-center gap-toolbar text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline"
              >
                <Phone className="h-3 w-3" />
                {t('bento.tiles.call', 'Call')}
              </TeamsCallLink>
            ) : null}
            {showCall && zoomPhoneConnected ? (
              <ZoomPhoneCallLink
                id={`${id}-call-zoom-phone`}
                phoneNumber={callPhoneNumber}
                callIntent={{ ticketId }}
                className="inline-flex items-center gap-toolbar text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline"
              >
                <Phone className="h-3 w-3" />
                {teamsPhoneConnected ? 'Zoom Phone' : t('bento.tiles.call', 'Call')}
              </ZoomPhoneCallLink>
            ) : null}
            {onLogInteraction ? (
              <button
                id={`${id}-log-interaction`}
                type="button"
                aria-label={t('bento.tiles.logInteraction', 'Log call or email')}
                className="text-[rgb(var(--color-text-400))] hover:text-[rgb(var(--color-text-700))]"
                onClick={onLogInteraction}
              >
                <Plus className="h-4 w-4" />
              </button>
            ) : null}
          </div>
        ) : undefined
      }
    >
      {loading ? (
        <TileSkeleton id={`${id}-loading`} />
      ) : !data || data.length === 0 ? (
        <BentoTileEmpty id={`${id}-empty`}>{t('bento.tiles.noCallsOrEmails', 'No calls or emails logged')}</BentoTileEmpty>
      ) : (
        <BentoRowList>
          {data.map((interaction) => (
            <InteractionRow
              key={interaction.interactionId}
              id={`${id}-row-${interaction.interactionId}`}
              interaction={interaction}
              onClick={onInteractionClick ? () => onInteractionClick(interaction.interactionId) : undefined}
              t={t}
            />
          ))}
        </BentoRowList>
      )}
    </BentoTile>
  );
}

function InteractionRow({
  id,
  interaction,
  onClick,
  t,
}: {
  id: string;
  interaction: TicketInteractionSummary;
  onClick?: () => void;
  t: (key: string, defaultValue: string) => string;
}) {
  const { locale } = useFormatters();
  const label = interaction.title || interaction.typeName || t('bento.tiles.interaction', 'Interaction');
  const date = new Date(interaction.interactionDate).toLocaleDateString(locale, { month: 'short', day: 'numeric' });

  if (onClick) {
    return (
      <BentoRow id={id} stacked className="hover:bg-[rgb(var(--color-border-50))] rounded-sm">
        <button
          id={`${id}-open`}
          type="button"
          onClick={onClick}
          className="flex w-full items-baseline gap-toolbar text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-primary-500))] rounded-sm"
        >
          <span className="min-w-0 truncate text-[rgb(var(--color-text-700))]">{label}</span>
          <span className="ml-auto flex-shrink-0 text-xs text-[rgb(var(--color-text-400))] whitespace-nowrap">{date}</span>
        </button>
      </BentoRow>
    );
  }

  return (
    <BentoRow
      id={id}
      meta={date}
    >
      <span className="min-w-0 truncate text-[rgb(var(--color-text-700))]">{label}</span>
    </BentoRow>
  );
}

function formatMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}m`;
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}

/** "Billing" tile — hours-only rollup for this ticket (v1: no dollar amounts). */
/** Billing rollup body; rendered standalone (BillingTile) or inside the Time & billing tile. */
export function BillingSummary({
  id,
  ticketId,
  refreshKey = 0,
  initialData,
  footer,
}: {
  id: string;
  ticketId: string;
  refreshKey?: number;
  initialData?: Promise<TicketBillingRollup | null>;
  /** Host-placed billing actions (e.g. Quick invoice), rendered under the rollup. */
  footer?: React.ReactNode;
}) {
  const { t } = useTranslation('features/tickets');
  const { getTicketBillingRollup } = useTicketDataSource().tiles;
  const { data, error, loading } = useTileData(
    () => getTicketBillingRollup(ticketId),
    [ticketId, refreshKey],
    t,
    initialData,
  );

  const rollup: TicketBillingRollup | null = data;

  if (error) {
    return <p id={`${id}-error`} className="text-sm text-red-700">{error}</p>;
  }
  return (
    <div id={id}>
      {loading ? (
        <TileSkeleton id={`${id}-loading`} />
      ) : !rollup || rollup.entryCount === 0 ? (
        <BentoTileEmptyScope><BentoTileEmpty id={`${id}-empty`} flush>{t('bento.tiles.nothingBillable', 'Nothing billable yet')}</BentoTileEmpty></BentoTileEmptyScope>
      ) : (
        <div className="text-sm space-y-fact">
          <div className="flex justify-between">
            <span className="text-[rgb(var(--color-text-500))]">{t('bento.tiles.billable', 'Billable')}</span>
            <span className="font-medium text-[rgb(var(--color-text-800))]">{formatMinutes(rollup.billableMinutes)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-[rgb(var(--color-text-500))]">{t('bento.tiles.invoicing', 'Invoicing')}</span>
            <span className="font-medium text-[rgb(var(--color-text-800))]">
              {rollup.uninvoicedBillableMinutes > 0
                ? t('bento.tiles.notInvoicedYet', '{{amount}} not invoiced yet', { amount: formatMinutes(rollup.uninvoicedBillableMinutes) })
                : t('bento.tiles.nothingWaiting', 'Nothing waiting')}
            </span>
          </div>
          {rollup.contractName ? (
            <div className="flex justify-between gap-toolbar">
              <span className="text-[rgb(var(--color-text-500))] flex-shrink-0">{t('bento.tiles.contract', 'Contract')}</span>
              <span className="font-medium text-[rgb(var(--color-text-800))] truncate" title={rollup.contractName}>
                {rollup.contractName}
              </span>
            </div>
          ) : null}
          {rollup.contractName ? (
            <p className="text-xs text-green-700 dark:text-green-400">{t('bento.tiles.coveredByContract', 'Covered by contract')}</p>
          ) : null}
        </div>
      )}
      {footer ? <div className="mt-fact flex flex-wrap items-center gap-x-toolbar gap-y-fact">{footer}</div> : null}
    </div>
  );
}

export function BillingTile(props: React.ComponentProps<typeof BillingSummary>) {
  const { t } = useTranslation('features/tickets');
  return (
    <BentoTile id={`${props.id}-tile`} title={t('bento.tiles.billing', 'Billing')} icon={<CreditCard className="h-4 w-4" />}>
      <BillingSummary {...props} />
    </BentoTile>
  );
}
