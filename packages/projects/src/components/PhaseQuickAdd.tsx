// server/src/components/projects/PhaseQuickAdd.tsx
'use client'
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { IProjectPhase } from '@alga-psa/types';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { SearchableSelect } from '@alga-psa/ui/components/SearchableSelect';
import { handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { addProjectPhase } from '../actions/projectActions';
import { getServices } from '../actions/serviceCatalogActions';
import { timeEntryServiceChoices, type TimeEntryServiceChoice } from '@alga-psa/core';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from 'react-i18next';
import { invalidateReferenceList } from '@alga-psa/ui/lib/referenceData';

interface PhaseQuickAddProps {
  projectId: string;
  onClose: () => void;
  onPhaseAdded: (newPhase: IProjectPhase) => void;
  onCancel: () => void;
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

const PhaseQuickAdd: React.FC<PhaseQuickAddProps> = ({ 
  projectId,
  onClose, 
  onPhaseAdded,
  onCancel
}) => {
  const { t } = useTranslation(['features/projects', 'common']);
  const [phaseName, setPhaseName] = useState('');
  const [description, setDescription] = useState('');
  const [startDate, setStartDate] = useState<Date | undefined>(undefined);
  const [endDate, setEndDate] = useState<Date | undefined>(undefined);
  const [serviceId, setServiceId] = useState<string | null>(null);
  const [services, setServices] = useState<TimeEntryServiceChoice[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);

  // The phase-level default is offered here so it does not have to be set again
  // by reopening the phase for editing right after creating it.
  useEffect(() => {
    let cancelled = false;
    getServices(1, 999)
      .then((response) => { if (!cancelled) setServices(response.services); })
      .catch(() => { if (!cancelled) setServices([]); });
    return () => { cancelled = true; };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setHasAttemptedSubmit(true);
    if (phaseName.trim() === '') return;

    setIsSubmitting(true);

    try {
      const phaseData = {
        project_id: projectId,
        phase_name: phaseName.trim(),
        description: description || null,
        start_date: startDate || null,
        end_date: endDate || null,
        service_id: serviceId,
        status: 'In Progress',
        order_number: 0, // Will be set by server
        wbs_code: '', // Will be set by server
      };

      const newPhase = await addProjectPhase(phaseData);
      if (isReturnedActionError(newPhase)) {
        handleError(newPhase);
        return;
      }
      invalidateReferenceList('projectsWithPhases');
      onPhaseAdded(newPhase);
      onClose();
    } catch (error) {
      handleError(error, t('projectPhases.addError', 'Failed to add phase. Please try again.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancel = () => {
    onCancel();
    onClose();
  };

  const footer = (
    <FormActions
      id="phase-quick-add"
      cancelId="cancel-phase-button"
      saveId="save-phase-button"
      mode="create"
      isSaving={isSubmitting}
      onCancel={handleCancel}
      form="phase-quick-add-form"
    />
  );

  return (
    <Dialog
      isOpen={true}
      onClose={() => {
        setHasAttemptedSubmit(false);
        onClose();
      }}
      title={t('projectPhases.newDialogTitle', 'New phase')}
      footer={footer}
    >
      <DialogContent>
          <Form id="phase-quick-add-form" onSubmit={handleSubmit}>
            <div className="space-y-field">
              <FormField label={t("projectPhases.phaseNamePlaceholder")} required error={!phaseName.trim() ? t("projectDetail.phaseNameRequired") : null}>
                <TextArea
                value={phaseName}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setPhaseName(e.target.value)}
                placeholder={t('projectPhases.phaseNamePlaceholder')}
                rows={1}
              />
              </FormField>
              <FormField label={t('fields.description', 'Description')}>
                <TextArea
                value={description}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setDescription(e.target.value)}
                placeholder={t('projectPhases.descriptionPlaceholder', 'Description')}
                rows={3}
              />
              </FormField>
              <FormRow>
                <FormField label={t('startDate', 'Start date')}>
                  <DatePicker
                    value={startDate}
                    onChange={setStartDate}
                    label={t('startDate', 'Start date')}
                    clearable={true}
                  />
                </FormField>
                <FormField label={t('endDate', 'End date')}>
                  <DatePicker
                    value={endDate}
                    onChange={setEndDate}
                    label={t('endDate', 'End date')}
                    clearable={true}
                  />
                </FormField>
              </FormRow>
              {/* Default service for time entries logged against this phase's tasks */}
              <FormField label={t('projectPhases.serviceLabel', 'Default service (for time entries)')} help={t('projectPhases.serviceHelp', "Used for time entries on this phase's tasks when the task itself sets no service.")}>
                <SearchableSelect
                  id="phase-quick-add-service-select"
                  value={serviceId || ''}
                  onChange={(value) => setServiceId(value || null)}
                  options={[
                    { value: '', label: t('projectPhases.noService', 'No service') },
                    ...timeEntryServiceChoices(services, serviceId).map((service) => ({
                      value: service.service_id,
                      label: service.service_name,
                    })),
                  ]}
                  placeholder={t('projectPhases.servicePlaceholder', 'Select default service')}
                  className="w-full"
                  dropdownMode="overlay"
                />
              </FormField>
            </div>
          </Form>
        </DialogContent>
    </Dialog>
  );
};

export default PhaseQuickAdd;
