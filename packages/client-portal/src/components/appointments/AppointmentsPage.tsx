'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { RequestAppointmentModal } from './RequestAppointmentModal';
import Spinner from '@alga-psa/ui/components/Spinner';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import type { ColumnDefinition } from '@alga-psa/types';
import { Calendar, Clock, User, FileText, AlertCircle, X, ExternalLink, List, LayoutGrid, MoreVertical, Eye, Pencil, Trash2, Download } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import { AppointmentsCalendar } from './AppointmentsCalendar';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import toast from 'react-hot-toast';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import { ListCard, ListCardBody, ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { getMyAppointmentRequests, cancelAppointmentRequest } from '@alga-psa/client-portal/actions';
import { toBrowserDate } from './dateUtils';
import type { AppointmentRequest } from './types';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';

const STATUS_TABS = ['all', 'pending', 'approved', 'declined'] as const;

export default function AppointmentsPage() {
  const { t } = useTranslation('features/appointments');
  const { t: tPortal } = useTranslation('client-portal');
  const { t: tCommon } = useTranslation('common');
  // A hardcoded 'en-US' ignored the client's country entirely, so a German
  // client still read US order and a 12-hour clock.
  const { formatDate } = useFormatters();

  const [appointments, setAppointments] = useState<AppointmentRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [isRequestModalOpen, setIsRequestModalOpen] = useState(false);
  const [editingAppointment, setEditingAppointment] = useState<AppointmentRequest | null>(null);
  const [selectedAppointment, setSelectedAppointment] = useState<AppointmentRequest | null>(null);
  const [appointmentToCancel, setAppointmentToCancel] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'list' | 'calendar'>('list');
  const [requestInitialDate, setRequestInitialDate] = useState<Date | null>(null);

  // The tabs above the list pick the status.
  const list = useListController({
    id: 'appointments',
    filters: [
      selectFilter({
        key: 'status',
        name: t('table.status'),
        all: 'all',
        options: STATUS_TABS.map((status) => ({ value: status, label: t(`filters.${status}`) })),
      }),
    ],
    rows: appointments,
    match: (appointment, { values }) => values.status === 'all' || appointment.status === values.status,
  });
  const filterStatus = list.query.values.status;

  const loadAppointments = useCallback(async () => {
    setLoading(true);
    try {
      // Don't send 'all' as a filter - it means no status filter
      const filters = filterStatus !== 'all' ? { status: filterStatus } : undefined;
      const result = await getMyAppointmentRequests(filters);
      if (result.success && result.data) {
        // Action returns IAppointmentRequest joined with service_name; the row shape
        // matches AppointmentRequest at runtime but the joined columns aren't on the
        // typed return.
        setAppointments(result.data as unknown as AppointmentRequest[]);
      } else {
        setAppointments([]);
        if (result.error) {
          toast.error(result.error);
        }
      }
    } catch (error) {
      handleError(error, t('errors.loadFailed'));
      setAppointments([]);
    } finally {
      setLoading(false);
    }
  }, [filterStatus, t]);

  useEffect(() => {
    loadAppointments();
  }, [loadAppointments]);

  const handleCancelAppointment = async () => {
    if (!appointmentToCancel) return;

    try {
      const result = await cancelAppointmentRequest({ appointment_request_id: appointmentToCancel });
      if (!result.success) {
        throw new Error(result.error || t('messages.cancelFailed'));
      }

      toast.success(t('messages.cancelSuccess'));
      if (result.teamsMeetingWarning) {
        toast(t('cancel.teamsMeetingCleanupNotice', {
          defaultValue: 'The linked Microsoft Teams meeting is being cancelled; attendees will see it removed from their calendars shortly.',
        }));
      }
      setAppointmentToCancel(null);
      loadAppointments();
    } catch (error) {
      handleError(error, t('messages.cancelFailed'));
    }
  };

  const appointmentToCancelRecord = useMemo(
    () => appointments.find((appointment) => appointment.appointment_request_id === appointmentToCancel) || null,
    [appointmentToCancel, appointments]
  );

  const getStatusBadge = (status: AppointmentRequest['status']) => {
    const variants: Record<AppointmentRequest['status'], { variant: 'default' | 'primary' | 'success' | 'warning' | 'error'; label: string }> = {
      pending: { variant: 'warning', label: t('status.pending') },
      approved: { variant: 'success', label: t('status.approved') },
      declined: { variant: 'error', label: t('status.declined') },
      cancelled: { variant: 'default', label: t('status.cancelled') }
    };

    const config = variants[status];
    return <Badge variant={config.variant}>{config.label}</Badge>;
  };

  const renderOnlineMeetingArtifacts = (appointment: AppointmentRequest, idPrefix: string) => {
    const artifacts = appointment.online_meeting_artifacts ?? [];
    if (artifacts.length === 0) {
      return null;
    }

    return (
      <div className="mt-block flex flex-wrap gap-toolbar">
        {artifacts.map((artifact) => {
          if (artifact.artifact_type === 'transcript' && !artifact.document_id) {
            return null;
          }

          const label = artifact.artifact_type === 'transcript'
            ? t('details.viewTranscript', 'View transcript')
            : t('details.downloadRecording', 'Download recording');
          const href = artifact.artifact_type === 'transcript'
            ? `/api/documents/${encodeURIComponent(artifact.document_id!)}/download`
            : `/api/online-meetings/recordings/${encodeURIComponent(artifact.artifact_id)}?portal=true`;

          return (
            <Button
              key={artifact.artifact_id}
              id={`${idPrefix}-${artifact.artifact_type}-${artifact.artifact_id}`}
              asChild
              variant="outline"
              size="sm"
            >
              <a href={href} target="_blank" rel="noopener noreferrer">
                {artifact.artifact_type === 'transcript' ? (
                  <FileText className="h-4 w-4 mr-toolbar" />
                ) : (
                  <Download className="h-4 w-4 mr-toolbar" />
                )}
                {label}
              </a>
            </Button>
          );
        })}
      </div>
    );
  };

  const columns: ColumnDefinition<AppointmentRequest>[] = [
    {
      title: t('table.service'),
      dataIndex: 'service_name',
      kind: 'name',
      render: (value: string, record: AppointmentRequest) => (
        <div
          className="font-medium cursor-pointer hover:text-[rgb(var(--color-primary-600))]"
          onClick={() => setSelectedAppointment(record)}
        >
          {value}
        </div>
      )
    },
    {
      title: t('table.dateTime'),
      dataIndex: 'requested_date',
      kind: 'date',
      keep: 1,
      render: (value: unknown, record: AppointmentRequest) => {
        const dt = toBrowserDate(value, record.requested_time, record.requester_timezone);
        const display = dt
          ? formatDate(dt, {
              month: 'short', day: 'numeric', year: 'numeric',
              hour: '2-digit', minute: '2-digit',
            })
          : t('notAvailable', { defaultValue: 'N/A' });

        return (
          <div className="text-sm">
            <div className="flex items-center gap-1 text-gray-900">
              <Calendar className="h-3 w-3" />
              {display}
            </div>
            <div className="flex items-center gap-1 text-gray-600 mt-fact">
              <Clock className="h-3 w-3" />
              {record.requested_duration} {t('table.minutes')}
            </div>
          </div>
        );
      }
    },
    {
      title: t('table.status'),
      dataIndex: 'status',
      kind: 'status',
      keep: 2,
      render: (value: AppointmentRequest['status']) => getStatusBadge(value)
    },
    {
      title: t('table.technician'),
      dataIndex: 'preferred_assigned_user_name',
      kind: 'person',
      keep: 3,
      render: (value: string) => (
        <div className="text-sm">
          {value || <span className="text-gray-400">{t('table.notAssigned')}</span>}
        </div>
      )
    },
    {
      title: t('table.actions'),
      dataIndex: 'appointment_request_id',
      kind: 'actions',
      keep: 'always',
      render: (value: string, record: AppointmentRequest) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`appointment-row-actions-${value}`}
              variant="ghost"
              size="sm"
              className="h-control w-control p-0"
              onClick={(e) => e.stopPropagation()}
              aria-label={t('table.rowActionsLabel', 'Row actions')}
            >
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              id={`view-appointment-${value}`}
              onSelect={() => setSelectedAppointment(record)}
            >
              <Eye className="mr-toolbar h-4 w-4" />
              {t('table.viewDetails')}
            </DropdownMenuItem>
            {record.status === 'pending' && (
              <>
                <DropdownMenuItem
                  id={`edit-appointment-${value}`}
                  onSelect={() => {
                    setEditingAppointment(record);
                    setIsRequestModalOpen(true);
                  }}
                >
                  <Pencil className="mr-toolbar h-4 w-4" />
                  {t('table.edit')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  id={`cancel-appointment-${value}`}
                  onSelect={() => setAppointmentToCancel(value)}
                  className="text-[rgb(var(--color-text-700))]"
                >
                  <Trash2 className="mr-toolbar h-4 w-4" />
                  {t('table.cancel')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )
    }
  ];

  if (loading) {
    return (
      <div className="flex justify-center items-center min-h-[400px]">
        <Spinner size="sm" />
        <span className="ml-block text-gray-600">{tCommon('common.loading')}</span>
      </div>
    );
  }

  return (
    <ListPage edge="shell">
      <ListPageHeading
        title={tPortal('nav.appointments', { defaultValue: 'Appointments' })}
        actions={
          <>
            <ViewSwitcher
              aria-label={t('views.label', 'Switch view')}
              currentView={viewMode}
              onChange={setViewMode}
              options={[
                {
                  value: 'list',
                  label: t('views.list', 'List'),
                  icon: List,
                  id: 'appointments-view-list',
                },
                {
                  value: 'calendar',
                  label: t('views.calendar', 'Calendar'),
                  icon: LayoutGrid,
                  id: 'appointments-view-calendar',
                },
              ]}
            />
            <Button
              id="request-appointment-button"
              variant="default"
              onClick={() => setIsRequestModalOpen(true)}
            >
              {t('page.requestButton')}
            </Button>
          </>
        }
      />
      {/* The calendar takes the whole width; only the table ends its card. */}
      <ListCard data-list-card={viewMode === 'calendar' ? undefined : ''}>
        <div className="border-b border-gray-200 px-list-x pt-list-y" data-list-toolbar>
          {/* Filter Tabs */}
          <div className="flex gap-toolbar">
            {STATUS_TABS.map((status) => (
              <button
                key={status}
                id={`filter-${status}-button`}
                onClick={() => list.setFilter('status', status)}
                className={`
                  px-4 py-2 text-sm font-medium border-b-2 transition-colors
                  ${filterStatus === status
                    ? 'border-[rgb(var(--color-primary-500))] text-[rgb(var(--color-primary-600))]'
                    : 'border-transparent text-gray-600 hover:text-gray-900 hover:border-gray-300'
                  }
                `}
              >
                {t(`filters.${status}`)}
                {status !== 'all' && (
                  <span className="ms-label px-2 py-0.5 rounded-full bg-gray-100 text-xs">
                    {appointments.filter(apt => apt.status === status).length}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Content */}
        {viewMode === 'calendar' ? (
          <AppointmentsCalendar
            appointments={list.rows}
            onSelect={(apt) => {
              const full = appointments.find(
                (a) => a.appointment_request_id === apt.appointment_request_id,
              );
              if (full) setSelectedAppointment(full);
            }}
            onCreateOnDate={(date) => {
              setRequestInitialDate(date);
              setIsRequestModalOpen(true);
            }}
          />
        ) : (
          <ListCardBody className="pt-list-y">
            {list.rows.length === 0 ? (
              <div className="p-card text-center">
                <Calendar className="h-12 w-12 text-gray-400 mx-auto mb-block" />
                <h3 className="text-lg font-medium text-gray-900 mb-head">
                  {t('page.noAppointments')}
                </h3>
                <p className="text-sm text-gray-600 mb-block">
                  {t('page.noAppointmentsDescription')}
                </p>
                <Button
                  id="request-first-appointment-button"
                  variant="default"
                  onClick={() => setIsRequestModalOpen(true)}
                >
                  {t('page.requestButton')}
                </Button>
              </div>
            ) : (
              <DataTable
                id="appointments-table"
                data={list.rows}
                columns={columns}
                pagination={true}
                {...list.paging}
                rowClassName={() => ""}
              />
            )}
          </ListCardBody>
        )}
      </ListCard>

      {/* Request Appointment Modal */}
      <RequestAppointmentModal
        open={isRequestModalOpen}
        onOpenChange={(open) => {
          setIsRequestModalOpen(open);
          if (!open) {
            setEditingAppointment(null);
            setRequestInitialDate(null);
          }
        }}
        onAppointmentRequested={loadAppointments}
        editingAppointment={editingAppointment}
        initialDate={requestInitialDate}
      />

      {/* Appointment Details Modal */}
      {selectedAppointment && (
        <Dialog
          isOpen={!!selectedAppointment}
          onClose={() => setSelectedAppointment(null)}
          title={t('details.title')}
          className="max-w-2xl"
        >
          <DialogContent>
            <div className="space-y-block">
              {/* Status Banner */}
              <div className={`p-tile rounded-lg ${
                selectedAppointment.status === 'approved' ? 'bg-success/10 border border-success/30' :
                selectedAppointment.status === 'declined' ? 'bg-destructive/10 border border-destructive/30' :
                selectedAppointment.status === 'cancelled' ? 'bg-gray-50 border border-gray-200' :
                'bg-warning/10 border border-warning/30'
              }`}>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-toolbar">
                    {getStatusBadge(selectedAppointment.status)}
                    <span className="text-sm font-medium">
                      {selectedAppointment.status === 'approved' && t('details.statusApproved')}
                      {selectedAppointment.status === 'pending' && t('details.statusPending')}
                      {selectedAppointment.status === 'declined' && t('details.statusDeclined')}
                      {selectedAppointment.status === 'cancelled' && t('details.statusCancelled')}
                    </span>
                  </div>
                </div>
                {selectedAppointment.status === 'declined' && selectedAppointment.declined_reason && (
                  <div className="mt-fact text-sm text-red-800">
                    <strong>{t('details.reason')}:</strong> {selectedAppointment.declined_reason}
                  </div>
                )}
              </div>

              {/* Appointment Details */}
              <div className="space-y-block">
                <div className="flex items-start gap-toolbar">
                  <FileText className="h-5 w-5 text-gray-500 mt-0.5" />
                  <div className="flex-1">
                    <div className="text-sm font-medium text-gray-700">
                      {t('details.reference')}
                    </div>
                    <div className="text-sm font-identifier text-gray-900">{selectedAppointment.appointment_request_id.slice(0, 8).toUpperCase()}</div>
                  </div>
                </div>

                <div className="flex items-start gap-toolbar">
                  <FileText className="h-5 w-5 text-gray-500 mt-0.5" />
                  <div className="flex-1">
                    <div className="text-sm font-medium text-gray-700">
                      {t('details.service')}
                    </div>
                    <div className="text-sm text-gray-900">{selectedAppointment.service_name}</div>
                  </div>
                </div>

                <div className="flex items-start gap-toolbar">
                  <Calendar className="h-5 w-5 text-gray-500 mt-0.5" />
                  <div className="flex-1">
                    <div className="text-sm font-medium text-gray-700">
                      {t('details.dateTime')}
                    </div>
                    <div className="text-sm text-gray-900">
                      {(() => {
                        const dt = toBrowserDate(
                          selectedAppointment.requested_date,
                          selectedAppointment.requested_time,
                          selectedAppointment.requester_timezone,
                        );
                        return dt
                          ? formatDate(dt, {
                              weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
                              hour: '2-digit', minute: '2-digit',
                            })
                          : t('notAvailable', { defaultValue: 'N/A' });
                      })()}
                    </div>
                    <div className="text-sm text-gray-600 mt-fact">
                      {selectedAppointment.requested_duration} {t('table.minutes')}
                    </div>
                  </div>
                </div>

                {selectedAppointment.online_meeting_url && (
                  <div className="flex items-start gap-toolbar">
                    <ExternalLink className="h-5 w-5 text-gray-500 mt-0.5" />
                    <div className="flex-1">
                      <div className="text-sm font-medium text-gray-700">
                        {t('details.teamsMeeting', 'Teams meeting')}
                      </div>
                      <Button
                        id="join-teams-meeting-client-portal-list"
                        type="button"
                        onClick={() => window.open(selectedAppointment.online_meeting_url!, '_blank', 'noopener,noreferrer')}
                        className="mt-head"
                      >
                        <ExternalLink className="h-4 w-4 mr-toolbar" />
                        {t('details.joinTeamsMeeting', 'Join Teams meeting')}
                      </Button>
                      {renderOnlineMeetingArtifacts(
                        selectedAppointment,
                        'client-portal-appointment-artifact-list',
                      )}
                    </div>
                  </div>
                )}

                {selectedAppointment.preferred_assigned_user_name && (
                  <div className="flex items-start gap-toolbar">
                    <User className="h-5 w-5 text-gray-500 mt-0.5" />
                    <div className="flex-1">
                      <div className="text-sm font-medium text-gray-700">
                        {t('details.technician')}
                      </div>
                      <div className="text-sm text-gray-900">
                        {selectedAppointment.preferred_assigned_user_name}
                      </div>
                    </div>
                  </div>
                )}

                {selectedAppointment.ticket_number && (
                  <div className="flex items-start gap-toolbar">
                    <FileText className="h-5 w-5 text-gray-500 mt-0.5" />
                    <div className="flex-1">
                      <div className="text-sm font-medium text-gray-700">
                        {t('details.linkedTicket')}
                      </div>
                      <div className="text-sm text-gray-900">{selectedAppointment.ticket_number}</div>
                    </div>
                  </div>
                )}

                {selectedAppointment.description && (
                  <div className="flex items-start gap-toolbar">
                    <FileText className="h-5 w-5 text-gray-500 mt-0.5" />
                    <div className="flex-1">
                      <div className="text-sm font-medium text-gray-700">
                        {t('details.description')}
                      </div>
                      <div className="text-sm text-gray-900 whitespace-pre-wrap">
                        {selectedAppointment.description}
                      </div>
                    </div>
                  </div>
                )}

                <div className="pt-field border-t border-gray-200">
                  {selectedAppointment.created_at && (() => {
                    try {
                      const date = new Date(selectedAppointment.created_at);
                      if (!isNaN(date.getTime())) {
                        return (
                          <div className="text-xs text-gray-500">
                            {t('details.created')}: {formatDate(date, { dateStyle: 'medium', timeStyle: 'short' })}
                          </div>
                        );
                      }
                    } catch {}
                    return null;
                  })()}
                  {selectedAppointment.approved_at && (() => {
                    try {
                      const date = new Date(selectedAppointment.approved_at);
                      if (!isNaN(date.getTime())) {
                        return (
                          <div className="text-xs text-gray-500 mt-1">
                            {t('details.approved')}: {formatDate(date, { dateStyle: 'medium', timeStyle: 'short' })}
                          </div>
                        );
                      }
                    } catch {}
                    return null;
                  })()}
                </div>
              </div>
            </div>

            <DialogFooter>
              {(selectedAppointment.status === 'pending' || selectedAppointment.status === 'approved') && (
                <Button
                  id="cancel-appointment-details-button"
                  variant="destructive"
                  onClick={() => {
                    setAppointmentToCancel(selectedAppointment.appointment_request_id);
                    setSelectedAppointment(null);
                  }}
                >
                  {t('details.cancelButton')}
                </Button>
              )}
              <Button
                id="close-details-button"
                variant="outline"
                onClick={() => setSelectedAppointment(null)}
              >
                {tCommon('common.close')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {/* Cancel Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={!!appointmentToCancel}
        onClose={() => setAppointmentToCancel(null)}
        onConfirm={handleCancelAppointment}
        title={t('cancel.title')}
        message={appointmentToCancelRecord?.online_meeting_url
          ? t('cancel.messageWithTeamsWarning', 'Are you sure you want to cancel this appointment request? This action cannot be undone. This will also delete the Microsoft Teams meeting.')
          : t('cancel.message')}
        confirmLabel={t('cancel.confirm')}
        cancelLabel={tCommon('common.cancel')}
      />
    </ListPage>
  );
}
