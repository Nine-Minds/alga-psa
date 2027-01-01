'use client';

import { FormField } from '@alga-psa/ui/components/FormField';
import { Form } from '@alga-psa/ui/components/Form';
import React, { useState, useEffect, useMemo } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Calendar } from '@alga-psa/ui/components/Calendar';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { AlertCircle, CheckCircle2, Calendar as CalendarIcon, Clock, User, FileText } from 'lucide-react';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { Badge } from '@alga-psa/ui/components/Badge';
import { format } from 'date-fns';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import { WizardProgress } from '@alga-psa/ui/components/onboarding/WizardProgress';
import {
  createAppointmentRequest,
  updateAppointmentRequest,
  getAvailableServicesAndTickets,
  getAvailableDatesForService,
  getAvailableTimeSlotsForDate
} from '@alga-psa/client-portal/actions';

interface AppointmentRequest {
  appointment_request_id: string;
  service_id: string;
  requested_date: string;
  requested_time: string;
  requested_duration: number;
  preferred_assigned_user_id?: string | null;
  description?: string | null;
  ticket_id?: string | null;
}

interface RequestAppointmentModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAppointmentRequested?: () => void;
  editingAppointment?: AppointmentRequest | null;
  /** Pre-fill the date selector when opening (e.g., from calendar day "+ button"). */
  initialDate?: Date | null;
}

interface Service {
  service_id: string;
  service_name: string;
  description?: string;
  service_type?: string;
  default_rate?: number;
  unit_of_measure?: string;
}

interface Ticket {
  ticket_id: string;
  ticket_number: string;
  title: string;
  source_ticket_numbers?: string[];
}

interface TimeSlot {
  time: string; // Display time in local timezone (HH:MM)
  startTime: string; // ISO timestamp (UTC)
  available: boolean;
  duration: number;
}

interface Technician {
  user_id: string;
  full_name: string;
}

const TOTAL_STEPS = 4;

export function RequestAppointmentModal({
  open,
  onOpenChange,
  onAppointmentRequested,
  editingAppointment,
  initialDate,
}: RequestAppointmentModalProps) {
  const { t } = useTranslation('features/appointments');
  const { t: tCommon } = useTranslation('common');
  const { formatDate } = useFormatters();
  const { money } = useCurrencyFormat();
  const isEditMode = !!editingAppointment;

  const STEP_LABELS = useMemo(
    () => [
      t('steps.service'),
      t('steps.date'),
      t('steps.time'),
      t('steps.confirm')
    ],
    [t]
  );

  // Form state
  const [currentStep, setCurrentStep] = useState(1);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Step 1: Service selection
  const [services, setServices] = useState<Service[]>([]);
  const [selectedServiceId, setSelectedServiceId] = useState<string>('');
  // MSP-owned: the service the MSP picked for its portal, or '' for "client chooses".
  const [mspDefaultServiceId, setMspDefaultServiceId] = useState<string>('');
  // MSP-owned: when off the action withholds rates, so there is nothing to show.
  const [showServiceRates, setShowServiceRates] = useState(true);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [linkedTicketId, setLinkedTicketId] = useState<string>('__no_ticket__');
  const [ticketSearchQuery, setTicketSearchQuery] = useState<string>('');

  // Step 2: Date selection
  const [selectedDate, setSelectedDate] = useState<Date | undefined>(undefined);
  const [availableDates, setAvailableDates] = useState<Date[]>([]);

  // Step 3: Time and technician selection
  const [timeSlots, setTimeSlots] = useState<TimeSlot[]>([]);
  const [selectedTime, setSelectedTime] = useState<string>(''); // Display time (HH:MM local)
  const [selectedTimeISO, setSelectedTimeISO] = useState<string>(''); // ISO timestamp (UTC)
  const [technicians, setTechnicians] = useState<Technician[]>([]);
  const [preferredTechnicianId, setPreferredTechnicianId] = useState<string>('__no_preference__');

  // Step 4: Description and confirmation
  const [description, setDescription] = useState<string>('');

  // Reset form when modal closes
  useEffect(() => {
    if (!open) {
      setTimeout(() => {
        resetForm();
      }, 300);
    }
  }, [open]);

  // Populate form when editing
  useEffect(() => {
    if (open && editingAppointment) {
      setSelectedServiceId(editingAppointment.service_id);
      setSelectedDate(new Date(editingAppointment.requested_date));
      setSelectedTime(editingAppointment.requested_time);
      setPreferredTechnicianId(editingAppointment.preferred_assigned_user_id || '__no_preference__');
      setDescription(editingAppointment.description || '');
      setLinkedTicketId(editingAppointment.ticket_id || '__no_ticket__');
    }
  }, [open, editingAppointment]);

  // Pre-fill date when launched from a specific calendar day.
  useEffect(() => {
    if (open && !editingAppointment && initialDate) {
      setSelectedDate(initialDate);
    }
  }, [open, editingAppointment, initialDate]);

  // Load services when modal opens
  useEffect(() => {
    if (open && currentStep === 1) {
      loadServices();
    }
  }, [open, currentStep]);

  // Load available dates when service is selected
  useEffect(() => {
    if (selectedServiceId && currentStep === 2) {
      loadAvailableDates();
    }
  }, [selectedServiceId, currentStep]);

  // Load time slots when date is selected
  useEffect(() => {
    if (selectedDate && currentStep === 3) {
      loadTimeSlots();
    }
  }, [selectedDate, currentStep]);

  // Reload time slots when preferred technician changes (to filter slots by their availability)
  useEffect(() => {
    if (selectedDate && currentStep === 3 && timeSlots.length > 0) {
      loadTimeSlots();
    }
  }, [preferredTechnicianId]);

  const resetForm = () => {
    setCurrentStep(1);
    setSelectedServiceId('');
    setLinkedTicketId('__no_ticket__');
    setTicketSearchQuery('');
    setSelectedDate(undefined);
    setSelectedTime('');
    setSelectedTimeISO('');
    setPreferredTechnicianId('__no_preference__');
    setDescription('');
    setError(null);
    setSuccessMessage(null);
  };

  const loadServices = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await getAvailableServicesAndTickets(editingAppointment?.service_id);

      if (result.success && result.data) {
        const data = result.data;
        setServices(data.services);
        setTickets(data.tickets);
        setShowServiceRates(data.show_service_rates);
        setMspDefaultServiceId(data.default_service_id || '');
        // The MSP owns this choice: only its configured default preselects, so
        // step 1 needs no interaction. An edit-mode selection, set before this
        // resolves, always wins.
        setSelectedServiceId(prev => prev || data.default_service_id || '');
      } else {
        setError(result.messageKey ? t(result.messageKey, { defaultValue: result.error }) : result.error || t('errors.loadServicesFailed'));
      }
    } catch (err) {
      console.error('Error loading services:', err);
      setError(t('errors.loadServicesFailed'));
    } finally {
      setIsLoading(false);
    }
  };

  const loadAvailableDates = async () => {
    setIsLoading(true);
    setError(null);
    try {
      // Get user's timezone for accurate availability calculation
      const userTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

      const result = await getAvailableDatesForService(selectedServiceId, userTimezone);

      if (result.success && result.data) {
        // Convert date strings to Date objects in local time (not UTC)
        // to avoid timezone shifts
        const dates = result.data.map(dateStr => {
          const [year, month, day] = dateStr.split('-').map(Number);
          return new Date(year, month - 1, day);
        });
        setAvailableDates(dates);
      } else {
        setError(result.messageKey ? t(result.messageKey, { defaultValue: result.error }) : result.error || t('errors.loadDatesFailed'));
      }
    } catch (err) {
      console.error('Error loading available dates:', err);
      setError(t('errors.loadDatesFailed'));
    } finally {
      setIsLoading(false);
    }
  };

  const loadTimeSlots = async () => {
    setIsLoading(true);
    setError(null);
    try {
      if (!selectedDate) return;

      const dateStr = format(selectedDate, 'yyyy-MM-dd');
      // Pass selected technician to filter slots by their availability
      // If no technician selected or "__no_preference__", pass undefined to show all available slots
      const technicianFilter = preferredTechnicianId && preferredTechnicianId !== '__no_preference__'
        ? preferredTechnicianId
        : undefined;

      // Get user's timezone for accurate availability calculation
      const userTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

      const result = await getAvailableTimeSlotsForDate(selectedServiceId, dateStr, 60, technicianFilter, userTimezone);

      if (result.success && result.data) {
        setTimeSlots(result.data.timeSlots);
        setTechnicians(result.data.technicians);
      } else {
        setError(result.messageKey ? t(result.messageKey, { defaultValue: result.error }) : result.error || t('errors.loadSlotsFailed'));
      }
    } catch (err) {
      console.error('Error loading time slots:', err);
      setError(t('errors.loadSlotsFailed'));
    } finally {
      setIsLoading(false);
    }
  };

  const handleNext = () => {
    if (currentStep < TOTAL_STEPS) {
      setCurrentStep(currentStep + 1);
      setError(null);
    }
  };

  const handleBack = () => {
    if (currentStep > 1) {
      setCurrentStep(currentStep - 1);
      setError(null);
    }
  };

  const handleSubmit = async () => {
    setIsSubmitting(true);
    setError(null);

    try {
      // Get duration from the selected time slot
      const selectedSlot = timeSlots.find(slot => slot.time === selectedTime);
      const duration = selectedSlot?.duration || editingAppointment?.requested_duration || 60;

      console.log('[RequestAppointmentModal] Submitting with duration:', {
        duration,
        preferredTechnicianId,
        selectedTime,
        slotDuration: selectedSlot?.duration
      });

      // Send the user's LOCAL wall-clock time along with their IANA timezone.
      // The server converts to a true UTC instant using the timezone; the
      // "received" and "approved" emails are rendered back in the user's tz.
      const userTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

      let result;

      if (isEditMode && editingAppointment) {
        // Update existing appointment
        result = await updateAppointmentRequest({
          appointment_request_id: editingAppointment.appointment_request_id,
          service_id: selectedServiceId,
          requested_date: format(selectedDate!, 'yyyy-MM-dd'),
          requested_time: selectedTime, // local HH:MM in requester_timezone
          requested_duration: duration,
          requester_timezone: userTimezone,
          preferred_assigned_user_id: preferredTechnicianId && preferredTechnicianId !== '__no_preference__' ? preferredTechnicianId : undefined,
          description: description || undefined,
          ticket_id: linkedTicketId && linkedTicketId !== '__no_ticket__' ? linkedTicketId : undefined,
        });
      } else {
        // Create new appointment
        result = await createAppointmentRequest({
          service_id: selectedServiceId,
          requested_date: format(selectedDate!, 'yyyy-MM-dd'),
          requested_time: selectedTime, // local HH:MM in requester_timezone
          requested_duration: duration,
          requester_timezone: userTimezone,
          preferred_assigned_user_id: preferredTechnicianId && preferredTechnicianId !== '__no_preference__' ? preferredTechnicianId : undefined,
          description: description || undefined,
          ticket_id: linkedTicketId && linkedTicketId !== '__no_ticket__' ? linkedTicketId : undefined,
        });
      }

      if (result.success) {
        // Close immediately and trigger refresh
        onAppointmentRequested?.();
        onOpenChange(false);
        resetForm();
      } else {
        setError(result.messageKey ? t(result.messageKey, { defaultValue: result.error }) : result.error || (isEditMode ? t('errors.updateFailed') : t('errors.createFailed')));
      }
    } catch (err) {
      console.error('Error submitting appointment request:', err);
      setError(isEditMode ? t('errors.updateFailed') : t('errors.createFailed'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const canProceedToStep2 = selectedServiceId !== '';
  const canProceedToStep3 = selectedDate !== undefined;
  const canProceedToStep4 = selectedTime !== '';
  const canSubmit = canProceedToStep4;

  // In edit mode, allow navigation to any step
  const canNavigateToStep = (stepIndex: number) => {
    if (!isEditMode) {
      return false; // In create mode, no direct navigation
    }

    // In edit mode, allow navigation to any step
    return true;
  };

  const handleStepClick = (stepIndex: number) => {
    if (canNavigateToStep(stepIndex)) {
      setCurrentStep(stepIndex + 1); // stepIndex is 0-based, currentStep is 1-based
      setError(null);
    }
  };

  const selectedService = useMemo(
    () => services.find(s => s.service_id === selectedServiceId),
    [services, selectedServiceId]
  );

  // Nothing left for the client to decide: the MSP named a default and it is
  // the only service on offer, so the picker gives way to a read-only line.
  // Without an MSP default the client still picks, even from a list of one.
  const serviceChosenByMsp = useMemo(
    () => !!mspDefaultServiceId
      && services.length === 1
      && services[0].service_id === mspDefaultServiceId,
    [mspDefaultServiceId, services]
  );

  const selectedTicket = useMemo(
    () => tickets.find(t => t.ticket_id === linkedTicketId),
    [tickets, linkedTicketId]
  );

  const selectedTechnician = useMemo(
    () => technicians.find(t => t.user_id === preferredTechnicianId),
    [technicians, preferredTechnicianId]
  );

  const selectedTimeSlot = useMemo(
    () => timeSlots.find(t => t.time === selectedTime),
    [timeSlots, selectedTime]
  );

  const serviceOptions = useMemo(
    () => services.map(service => ({
      value: service.service_id,
      label: service.service_name
    })),
    [services]
  );

  const filteredTickets = useMemo(() => {
    if (!ticketSearchQuery.trim()) {
      return tickets;
    }
    const query = ticketSearchQuery.toLowerCase();
    return tickets.filter(ticket =>
      ticket.ticket_number.toLowerCase().includes(query) ||
      ticket.title.toLowerCase().includes(query) ||
      ticket.source_ticket_numbers?.some(number => number.toLowerCase().includes(query))
    );
  }, [tickets, ticketSearchQuery]);

  const ticketOptions = useMemo(
    () => [
      { value: '__no_ticket__', label: t('step1.noTicket') },
      ...filteredTickets.map(ticket => ({
        value: ticket.ticket_id,
        label: `${ticket.ticket_number} - ${ticket.title}`
      }))
    ],
    [filteredTickets, t]
  );

  const technicianOptions = useMemo(
    () => [
      { value: '__no_preference__', label: t('step3.noPreference') },
      ...technicians.map(tech => ({
        value: tech.user_id,
        label: tech.full_name
      }))
    ],
    [technicians, t]
  );

  const renderStepContent = () => {
    if (isLoading) {
      return (
        <div className="flex items-center justify-center py-empty">
          <Spinner size="sm" />
          <span className="ml-block text-[rgb(var(--color-text-600))]">{tCommon('common.loading')}</span>
        </div>
      );
    }

    if (successMessage) {
      return (
        <div className="flex flex-col items-center justify-center py-empty">
          <CheckCircle2 className="h-16 w-16 text-green-500 mb-head" />
          <p className="text-lg font-medium text-[rgb(var(--color-text-900))] mb-fact">{successMessage}</p>
          <p className="text-sm text-[rgb(var(--color-text-600))]">
            {isEditMode
              ? t('messages.updateSuccessDetail')
              : t('messages.requestSuccessDetail')
            }
          </p>
        </div>
      );
    }

    switch (currentStep) {
      case 1:
        return (
          <div className="space-y-field">
            <div>
              <h3 className="text-lg font-medium text-[rgb(var(--color-text-900))] mb-title">
                {t('step1.title')}
              </h3>
              <p className="text-sm text-[rgb(var(--color-text-600))] mb-block">
                {serviceChosenByMsp ? t('step1.preselectedServiceNotice') : t('step1.description')}
              </p>

              {/* The MSP's default is the only service on offer: the picker is
                  dropped and the service is shown read-only in the info panel
                  below. */}
              {!serviceChosenByMsp && (
                <FormField label={t('step1.serviceLabel')}>
                  <CustomSelect
                    id="appointment-service-select"
                    value={selectedServiceId || undefined}
                    onValueChange={setSelectedServiceId}
                    options={serviceOptions}
                    placeholder={t('step1.selectService')}
                  />
                </FormField>
              )}

              {selectedService && (
                <Alert variant="info" className="mt-block">
                  <AlertTitle>{selectedService.service_name}</AlertTitle>
                  <AlertDescription>
                    {serviceChosenByMsp && (
                      <p className="mb-fact font-medium" id="appointment-service-readonly">
                        {t('step1.serviceReadOnlyLabel')}
                      </p>
                    )}
                    {selectedService.description && (
                      <p className="mb-head">{selectedService.description}</p>
                    )}
                    {selectedService.service_type && (
                      <div className="flex items-center gap-toolbar">
                        <Badge variant="primary">{selectedService.service_type}</Badge>
                        {showServiceRates && Number(selectedService.default_rate) > 0 && (
                          <span>{money(Number(selectedService.default_rate))}/{resolveUnitOfMeasure({ catalog: { label: selectedService.unit_of_measure }, fallback: 'HUR' }).label}</span>
                        )}
                      </div>
                    )}
                  </AlertDescription>
                </Alert>
              )}
            </div>

            <div>

              {tickets.length > 5 && (
                <input
                  type="text"
                  id="ticket-search-input"
                  placeholder={t('step1.searchTickets', { defaultValue: 'Search tickets...' })}
                  value={ticketSearchQuery}
                  onChange={(e) => setTicketSearchQuery(e.target.value)}
                  className="w-full px-3 h-control mb-field border border-[rgb(var(--color-border-300))] rounded-md text-sm bg-[rgb(var(--color-card))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent"
                />
              )}

              <FormField label={t('step1.ticketLabel')}>
                <CustomSelect
                  id="appointment-ticket-select"
                  value={linkedTicketId || undefined}
                  onValueChange={setLinkedTicketId}
                  options={ticketOptions}
                  placeholder={t('step1.selectTicket')}
                />
              </FormField>

              {ticketSearchQuery && filteredTickets.length === 0 && (
                <p className="text-xs text-red-600 mt-help">
                  {t('step1.noTicketsFound', { defaultValue: 'No tickets found matching your search' })}
                </p>
              )}

              <p className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                {t('step1.ticketHint')}
              </p>
            </div>
          </div>
        );

      case 2:
        return (
          <div className="space-y-block">
            <div>
              <h3 className="text-lg font-medium text-[rgb(var(--color-text-900))] mb-title">
                {t('step2.title')}
              </h3>
              <p className="text-sm text-[rgb(var(--color-text-600))] mb-block">
                {t('step2.description')}
              </p>

              <div className="flex justify-center">
                <Calendar
                  mode="single"
                  selected={selectedDate}
                  onSelect={setSelectedDate}
                  disabled={(date) => {
                    const dateStr = format(date, 'yyyy-MM-dd');
                    return !availableDates.some(d => format(d, 'yyyy-MM-dd') === dateStr);
                  }}
                  fromDate={new Date()}
                />
              </div>

              {selectedDate && (
                <div className="mt-block p-tile bg-success/10 rounded-lg border border-success/30">
                  <div className="flex items-center gap-toolbar text-[rgb(var(--color-text-800))]">
                    <CalendarIcon className="h-4 w-4" />
                    <span className="font-medium">
                      {t('step2.selectedDate')}: {formatDate(selectedDate, { dateStyle: 'long' })}
                    </span>
                  </div>
                </div>
              )}
            </div>
          </div>
        );

      case 3:
        return (
          <div className="space-y-field">
            <div>
              <h3 className="text-lg font-medium text-[rgb(var(--color-text-900))] mb-title">
                {t('step3.title')}
              </h3>
              <p className="text-sm text-[rgb(var(--color-text-600))] mb-block">
                {t('step3.description')}
              </p>

              {selectedDate && (
                <div className="mb-block p-tile bg-[rgb(var(--color-border-50))] rounded-lg">
                  <div className="flex items-center gap-toolbar text-[rgb(var(--color-text-700))]">
                    <CalendarIcon className="h-4 w-4" />
                    <span className="font-medium">{formatDate(selectedDate, { dateStyle: 'full' })}</span>
                  </div>
                </div>
              )}

              <div className="mb-field">
                <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
                  {t('step3.selectTime')} <span className="text-red-500">*</span>
                </label>
                {timeSlots.length === 0 ? (
                  <div className="p-empty bg-[rgb(var(--color-border-50))] border border-[rgb(var(--color-border-200))] rounded-lg text-center text-[rgb(var(--color-text-600))]">
                    <Clock className="h-8 w-8 text-[rgb(var(--color-text-400))] mx-auto mb-head" />
                    <p className="text-sm">{t('step3.noTimeSlotsAvailable', {
                      defaultValue: 'No time slots available for this date. Please select a different date.',
                    })}</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-3 gap-2">
                    {timeSlots.map((slot) => (
                      <button
                        key={slot.time}
                        id={`time-slot-${slot.time.replace(':', '-')}`}
                        onClick={() => {
                          if (slot.available) {
                            setSelectedTime(slot.time);
                            setSelectedTimeISO(slot.startTime);
                          }
                        }}
                        disabled={!slot.available}
                        className={`
                          p-3 rounded-lg border-2 text-sm font-medium transition-all
                          ${selectedTime === slot.time
                            ? 'chip-primary border-[rgb(var(--color-primary-500))]'
                            : slot.available
                              ? 'border-[rgb(var(--color-border-200))] hover:border-[rgb(var(--color-primary-300))] hover:bg-[rgb(var(--color-primary-50))]'
                              : 'border-[rgb(var(--color-border-100))] bg-[rgb(var(--color-border-50))] text-[rgb(var(--color-text-500))] cursor-not-allowed'
                          }
                        `}
                      >
                        <div className="flex items-center justify-center gap-1">
                          <Clock className="h-3 w-3" />
                          {slot.time}
                        </div>
                        <div className="text-xs mt-fact">
                          {slot.duration} {t('step3.minutes')}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <FormField label={t('step3.technicianLabel')} help={t('step3.technicianHint')}>
                  <CustomSelect
                    id="appointment-technician-select"
                    value={preferredTechnicianId || undefined}
                    onValueChange={setPreferredTechnicianId}
                    options={technicianOptions}
                    placeholder={t('step3.selectTechnician')}
                  />
                </FormField>
              </div>
            </div>
          </div>
        );

      case 4:
        return (
          <div className="space-y-block">
            <div>
              <h3 className="text-lg font-medium text-[rgb(var(--color-text-900))] mb-title">
                {t('step4.title')}
              </h3>
              <p className="text-sm text-[rgb(var(--color-text-600))] mb-block">
                {t('step4.description')}
              </p>

              <div className="mb-block">
                <FormField label={t('details.description')}>
                  <TextArea
                    id="appointment-description"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t('step4.descriptionPlaceholder')}
                    rows={4}
                    className="w-full"
                  />
                </FormField>
              </div>

              <div className="bg-[rgb(var(--color-border-50))] rounded-lg p-tile border border-[rgb(var(--color-border-200))]">
                <h4 className="font-semibold text-[rgb(var(--color-text-900))] mb-head">
                  {t('step4.summaryTitle')}
                </h4>

                <div className="space-y-block">
                  <div className="flex items-start gap-toolbar">
                    <FileText className="h-5 w-5 text-[rgb(var(--color-text-500))] mt-0.5" />
                    <div>
                      <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                        {t('step4.service')}
                      </div>
                      <div className="text-sm text-[rgb(var(--color-text-900))]">{selectedService?.service_name}</div>
                    </div>
                  </div>

                  <div className="flex items-start gap-toolbar">
                    <CalendarIcon className="h-5 w-5 text-[rgb(var(--color-text-500))] mt-0.5" />
                    <div>
                      <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                        {t('step4.dateTime')}
                      </div>
                      <div className="text-sm text-[rgb(var(--color-text-900))]">
                        {selectedDate && formatDate(selectedDate, { dateStyle: 'full' })} {t('step4.at')} {selectedTime}
                      </div>
                      <div className="text-xs text-[rgb(var(--color-text-600))]">
                        {t('step4.duration')}: {selectedTimeSlot?.duration} {t('step3.minutes')}
                      </div>
                    </div>
                  </div>

                  {selectedTechnician && (
                    <div className="flex items-start gap-toolbar">
                      <User className="h-5 w-5 text-[rgb(var(--color-text-500))] mt-0.5" />
                      <div>
                        <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                          {t('step4.technician')}
                        </div>
                        <div className="text-sm text-[rgb(var(--color-text-900))]">{selectedTechnician.full_name}</div>
                      </div>
                    </div>
                  )}

                  {selectedTicket && (
                    <div className="flex items-start gap-toolbar">
                      <FileText className="h-5 w-5 text-[rgb(var(--color-text-500))] mt-0.5" />
                      <div>
                        <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                          {t('step4.linkedTicket')}
                        </div>
                        <div className="text-sm text-[rgb(var(--color-text-900))]">
                          {selectedTicket.ticket_number} - {selectedTicket.title}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <Alert variant="info" className="mt-block">
                <AlertCircle className="h-5 w-5" />
                <AlertDescription>
                  {t('step4.approvalNote')}
                </AlertDescription>
              </Alert>
            </div>
          </div>
        );

      default:
        return null;
    }
  };

  const footer = !successMessage ? (
    <div className="flex justify-end space-x-toolbar">
      {currentStep > 1 && (
        <Button
          id="appointment-back-button"
          type="button"
          variant="outline"
          onClick={handleBack}
          disabled={isSubmitting}
        >
          {tCommon('common.back')}
        </Button>
      )}

      {currentStep < TOTAL_STEPS ? (
        <Button
          id="appointment-next-button"
          type="button"
          variant="default"
          onClick={handleNext}
          disabled={
            isLoading ||
            (currentStep === 1 && !canProceedToStep2) ||
            (currentStep === 2 && !canProceedToStep3) ||
            (currentStep === 3 && !canProceedToStep4)
          }
        >
          {tCommon('common.next')}
        </Button>
      ) : (
        <Button
          id="appointment-submit-button"
          type="button"
          variant="default"
          onClick={handleSubmit}
          disabled={isSubmitting || !canSubmit}
        >
          {isSubmitting
            ? tCommon('common.submitting')
            : isEditMode
              ? t('step4.update')
              : t('step4.submit')
          }
        </Button>
      )}
    </div>
  ) : undefined;

  return (
    <Dialog
      isOpen={open}
      onClose={() => !isSubmitting && onOpenChange(false)}
      title={isEditMode ? t('modal.editTitle') : t('modal.title')}
      footer={footer}
    >
      <DialogContent>
        <Form nested error={error} onSubmit={()=>{}}>

        {!successMessage && (
          <div className="mb-block">
            <WizardProgress
              steps={STEP_LABELS}
              currentStep={currentStep - 1}
              completedSteps={new Set()}
              canNavigateToStep={canNavigateToStep}
              onStepClick={handleStepClick}
            />
          </div>
        )}

        {renderStepContent()}
        </Form>
      </DialogContent>
    </Dialog>
  );
}
