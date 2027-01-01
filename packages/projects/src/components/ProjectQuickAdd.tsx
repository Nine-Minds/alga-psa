'use client'

import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { IProject, IStatus } from '@alga-psa/types';
import { IClientPortalConfig, DEFAULT_CLIENT_PORTAL_CONFIG } from '@alga-psa/types';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { createProject, getProjectStatuses } from '../actions/projectActions';
import { getTenantProjectStatuses } from '../actions/projectTaskStatusActions';
import { loadServiceOptions } from '../lib/serviceOptions';
import { timeEntryServiceChoices, type TimeEntryServiceChoice } from '@alga-psa/core';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { QuickAddStatus } from '@alga-psa/ui/components/QuickAddStatus';
import { createStatus as createStatusAction } from '@alga-psa/reference-data/actions/status-actions/statusActions';
import { IContact } from '@alga-psa/types';
import { getAllUsersBasic } from '@alga-psa/user-composition/actions/userQueryActions';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';
import { IUser } from '@shared/interfaces/user.interfaces';
import { ProjectTaskStatusSelector } from './ProjectTaskStatusSelector';
import { QuickAddTagPicker } from '@alga-psa/tags/components/QuickAddTagPicker';
import type { PendingTag } from '@alga-psa/types';
import { createTagsForEntity } from '@alga-psa/tags/actions/tagActions';
import ClientPortalConfigEditor from './ClientPortalConfigEditor';
import { ChevronDown, ChevronRight, Settings } from 'lucide-react';
import { useClientIntegration } from '../context/ClientIntegrationContext';
import { useTranslation } from 'react-i18next';
import { invalidateReferenceList } from '@alga-psa/ui/lib/referenceData';

interface ProjectQuickAddProps {
  onClose: () => void;
  onProjectAdded: (newProject: IProject) => void;
}

const ProjectQuickAdd: React.FC<ProjectQuickAddProps> = ({ onClose, onProjectAdded }) => {
  const { t } = useTranslation(['features/projects', 'common']);
  const { getContactsByClient, getAllContacts, renderQuickAddContact, renderQuickAddClient } = useClientIntegration();
  const [projectName, setProjectName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [isQuickAddContactOpen, setIsQuickAddContactOpen] = useState(false);
  const [isQuickAddClientOpen, setIsQuickAddClientOpen] = useState(false);
  const [users, setUsers] = useState<IUser[]>([]);
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [startDate, setStartDate] = useState<Date | undefined>(undefined);
  const [endDate, setEndDate] = useState<Date | undefined>(undefined);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [statuses, setStatuses] = useState<IStatus[]>([]);
  const [selectedStatusId, setSelectedStatusId] = useState<string | null>(null);
  const [taskStatuses, setTaskStatuses] = useState<IStatus[]>([]);
  const [selectedTaskStatuses, setSelectedTaskStatuses] = useState<Array<{ status_id: string; display_order: number }>>([]);
  const [budgetedHours, setBudgetedHours] = useState<number | undefined>(undefined);
  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(null);
  const [services, setServices] = useState<TimeEntryServiceChoice[]>([]);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [pendingTags, setPendingTags] = useState<PendingTag[]>([]);
  const [clientPortalConfig, setClientPortalConfig] = useState<IClientPortalConfig>(DEFAULT_CLIENT_PORTAL_CONFIG);
  const [showClientPortalConfig, setShowClientPortalConfig] = useState(false);
  const [showQuickAddProjectStatus, setShowQuickAddProjectStatus] = useState(false);
  const pendingStatusSelectRef = React.useRef<string | null>(null);

  // Apply pending status selection after statuses array is updated
  useEffect(() => {
    if (pendingStatusSelectRef.current) {
      const id = pendingStatusSelectRef.current;
      pendingStatusSelectRef.current = null;
      setSelectedStatusId(id);
    }
  }, [statuses]);

  useEffect(() => {
    const fetchData = async () => {
      try {
        const [allUsers, projectStatusesResult, projectTaskStatuses, servicesResponse] = await Promise.all([
          getAllUsersBasic(),
          getProjectStatuses(),
          getTenantProjectStatuses(),
          loadServiceOptions()
        ]);
        setUsers(allUsers);
        setServices(servicesResponse);
        if (isActionPermissionError(projectStatusesResult)) {
          handleError(projectStatusesResult.permissionError);
          return;
        }
        if (isActionPermissionError(projectTaskStatuses) || isActionMessageError(projectTaskStatuses)) {
          handleError(getErrorMessage(projectTaskStatuses));
          setTaskStatuses([]);
        } else {
          setTaskStatuses(projectTaskStatuses);
        }
        setStatuses(projectStatusesResult);
        // Default selection is now handled by ProjectTaskStatusSelector component
      } catch (error) {
        console.error('Error fetching data:', error);
      }
    };
    fetchData();
  }, []);

  useEffect(() => {
    const fetchContacts = async () => {
      try {
        const contactsData = selectedClientId
          ? await getContactsByClient(selectedClientId, 'all')
          : await getAllContacts('all');
        setContacts(contactsData);
      } catch (error) {
        console.error('Error fetching contacts:', error);
        setContacts([]);
      }
    };
    fetchContacts();
  }, [selectedClientId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setHasAttemptedSubmit(true);

    const errors: string[] = [];
    if (projectName.trim() === '') {
      errors.push(t('quickAdd.projectNameRequired', 'Project name is required'));
    }
    if (!selectedClientId) {
      errors.push(t('quickAdd.clientRequired', 'Client is required'));
    }
    if (!selectedStatusId) {
      errors.push(t('quickAdd.projectStatusRequired', 'Project status is required'));
    }
    if (selectedTaskStatuses.length === 0) {
      errors.push(t('quickAdd.taskStatusRequired', 'At least one task status must be selected'));
    }

    if (errors.length > 0) {
      setValidationErrors(errors);
      return;
    }

    setValidationErrors([]);

    setIsSubmitting(true);

    try {
      // These checks are redundant since we validate above, but TypeScript needs them
      if (!selectedClientId || !selectedStatusId) {
        return;
      }

      const projectData: Omit<IProject, 'project_id' | 'created_at' | 'updated_at' | 'tenant' | 'wbs_code' | 'project_number'> = {
        project_name: projectName,
        description: description || null,
        client_id: selectedClientId,
        start_date: startDate || null,
        end_date: endDate || null,
        is_inactive: false,
        status: selectedStatusId,
        assigned_to: selectedUserId || null,
        contact_name_id: selectedContactId || null,
        budgeted_hours: budgetedHours === undefined ? null : Math.round(budgetedHours * 60),
        client_portal_config: clientPortalConfig,
        service_id: selectedServiceId
      };

      // Create the project with selected task statuses in specified order
      const statusIds = selectedTaskStatuses
        .sort((a, b) => a.display_order - b.display_order)
        .map(s => s.status_id);

      const newProject = await createProject(projectData, statusIds);
      if (isActionPermissionError(newProject) || isActionMessageError(newProject)) {
        handleError(getErrorMessage(newProject));
        return;
      }

      // A new project appears in the activities project filter without a reload.
      invalidateReferenceList('projectsWithPhases');

      // Create tags for the new project
      let createdTags: typeof newProject.tags = [];
      if (pendingTags.length > 0) {
        try {
          createdTags = await createTagsForEntity(newProject.project_id, 'project', pendingTags);
          if (createdTags.length < pendingTags.length) {
            toast.error(t('quickAdd.tagCreatePartialError', '{{count}} tag(s) could not be created', {
              count: pendingTags.length - createdTags.length,
            }));
          }
        } catch (tagError) {
          console.error("Error creating project tags:", tagError);
        }
      }

      // Pass project with tags to callback
      onProjectAdded({ ...newProject, tags: createdTags });

      onClose();

      // Show success toast *after* potential state updates in parent
      toast.success(t('quickAdd.createdSuccess', 'Project created successfully'));
    } catch (error) {
      handleError(error, t('quickAdd.createError', 'Failed to create project. Please try again.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const footer = (
    <FormActions
      id="project-quick-add"
      form="project-quick-add-form"
      mode="create"
      cancelId='cancel-button'
      saveId='create-button'
      onCancel={() => {
        setHasAttemptedSubmit(false);
        setValidationErrors([]);
        onClose();
      }}
      isSaving={isSubmitting}
    />
  );

  return (
    <>
    <Dialog
      isOpen={true}
      onClose={() => {
        setHasAttemptedSubmit(false);
        setValidationErrors([]);
        onClose();
      }}
      title={t('quickAdd.title', 'New project')}
      footer={footer}
    >
      <DialogContent>
          <Form id="project-quick-add-form" onSubmit={handleSubmit}>
            <div className="space-y-field">
              <FormField label={t("quickAdd.projectNamePlaceholder")} required error={!projectName.trim() ? t("quickAdd.projectNameRequired") : null}>
                <TextArea
                value={projectName}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setProjectName(e.target.value)}
                placeholder={t('quickAdd.projectNamePlaceholder', 'Project name')}
                rows={1}
                autoFocus
              />
              </FormField>
              <FormField label={t('fields.description', 'Description')}>
                <TextArea
                value={description}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setDescription(e.target.value)}
                placeholder={t('quickAdd.descriptionPlaceholder', 'Description')}
                rows={3}
              />
              </FormField>
              <FormField label={t('quickAdd.statusLabel', 'Status')} required error={!selectedStatusId ? t('quickAdd.projectStatusRequired') : null}>
                <CustomSelect
                  value={selectedStatusId || ''}
                  onValueChange={setSelectedStatusId}
                  options={statuses.map((status): { value: string; label: string } => ({
                    value: status.status_id,
                    label: status.name
                  }))}
                  placeholder={t('quickAdd.statusPlaceholder', 'Select status')}
                  onAddNew={() => setShowQuickAddProjectStatus(true)}
                  addNewLabel={t('settings.statuses.create_new', 'New status')}
                />
              </FormField>
              <FormField label={t('quickAdd.clientLabel', 'Client')} required error={!selectedClientId ? t('quickAdd.clientRequired') : null}>
                <ClientPicker
                  id='client-picker'
                  onSelect={setSelectedClientId}
                  selectedClientId={selectedClientId}
                  filterState={filterState}
                  onFilterStateChange={setFilterState}
                  clientTypeFilter={clientTypeFilter}
                  onClientTypeFilterChange={setClientTypeFilter}
                  onAddNew={() => setIsQuickAddClientOpen(true)}
                />
              </FormField>
              <FormField label={t('quickAdd.contactLabel', 'Contact')}>
                <ContactPicker
                  id='contact-picker'
                  contacts={contacts}
                  value={selectedContactId || ''}
                  onValueChange={setSelectedContactId}
                  clientId={selectedClientId || undefined}
                  placeholder={t('quickAdd.contactPlaceholder', 'Select contact')}
                  buttonWidth="full"
                  onAddNew={selectedClientId ? () => setIsQuickAddContactOpen(true) : undefined}
                />
              </FormField>
              <FormField label={t('quickAdd.projectManagerLabel', 'Project manager')}>
                <UserPicker
                  value={selectedUserId || ''}
                  onValueChange={setSelectedUserId}
                  users={users}
                  getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                  labelStyle="none"
                  buttonWidth="full"
                  size="sm"
                  placeholder={t('quickAdd.projectManagerPlaceholder', 'Select assignee')}
                />
              </FormField>
              <FormField label={t('quickAdd.budgetedHoursLabel', 'Budgeted hours')}>
                <NumericInput
                  id="budgeted_hours"
                  name="budgeted_hours"
                  min={0}
                  step={0.25}
                  value={budgetedHours}
                  onChange={setBudgetedHours}
                />
              </FormField>
              {/* Default service for time entries on this project's tasks */}
              <FormField label={t('quickAdd.serviceLabel', 'Default service (for time entries)')} help={t('quickAdd.serviceHelp', 'Used for time entries on this project when neither the task nor its phase sets a service.')}>
                <CustomSelect
                  id="project-quick-add-service-select"
                  value={selectedServiceId || ''}
                  onValueChange={(value) => setSelectedServiceId(value || null)}
                  options={[
                    { value: '', label: t('quickAdd.noService', 'No service') },
                    ...timeEntryServiceChoices(services, selectedServiceId).map((service): { value: string; label: string } => ({
                      value: service.service_id,
                      label: service.service_name
                    }))
                  ]}
                  placeholder={t('quickAdd.servicePlaceholder', 'Select default service')}
                />
              </FormField>
              <FormRow>
                <FormField label={t('quickAdd.startDateLabel', 'Start date')}>
                  <DatePicker
                    value={startDate}
                    onChange={setStartDate}
                    label={t('quickAdd.startDateLabel', 'Start date')}
                  />
                </FormField>
                <FormField label={t('quickAdd.endDateLabel', 'End date')}>
                  <DatePicker
                    value={endDate}
                    onChange={setEndDate}
                    label={t('quickAdd.endDateLabel', 'End date')}
                  />
                </FormField>
              </FormRow>
              <FormField label={t('settings.statuses.project.title')} required
                error={selectedTaskStatuses.length === 0 ? t('quickAdd.taskStatusRequired') : null}>
              <ProjectTaskStatusSelector
                availableStatuses={taskStatuses}
                selectedStatuses={selectedTaskStatuses}
                onChange={setSelectedTaskStatuses}
                onStatusCreated={(newStatus) => {
                  // Add new status to the available list
                  setTaskStatuses(prev => [...prev, newStatus]);
                }}
              />
              </FormField>
              <QuickAddTagPicker
                id="quick-add-project-tags"
                entityType="project"
                pendingTags={pendingTags}
                onPendingTagsChange={setPendingTags}
                disabled={isSubmitting}
              />
              {/* Client Portal Visibility - Expandable Section */}
              <div className="border-t pt-field mt-2">
                <button
                  type="button"
                  onClick={() => setShowClientPortalConfig(!showClientPortalConfig)}
                  className="flex items-center gap-toolbar text-sm font-medium text-gray-700 hover:text-gray-900"
                >
                  {showClientPortalConfig ? (
                    <ChevronDown className="h-4 w-4" />
                  ) : (
                    <ChevronRight className="h-4 w-4" />
                  )}
                  <Settings className="h-4 w-4" />
                  <span>{t('quickAdd.clientPortalVisibility', 'Client portal visibility')}</span>
                </button>
                {showClientPortalConfig && (
                  <div className="mt-block">
                    <ClientPortalConfigEditor
                      config={clientPortalConfig}
                      onChange={setClientPortalConfig}
                      disabled={isSubmitting}
                    />
                  </div>
                )}
              </div>
            </div>
          </Form>
        </DialogContent>
    </Dialog>

      {renderQuickAddContact({
        isOpen: isQuickAddContactOpen,
        onClose: () => setIsQuickAddContactOpen(false),
        onContactAdded: (newContact) => {
          setContacts(prev => [...prev, newContact]);
          setSelectedContactId(newContact.contact_name_id);
        },
        selectedClientId: selectedClientId || null,
      })}

      {renderQuickAddClient({
        open: isQuickAddClientOpen,
        onOpenChange: setIsQuickAddClientOpen,
        onClientAdded: (newClient) => {
          setSelectedClientId(newClient.client_id);
        },
        skipSuccessDialog: true,
      })}

      <QuickAddStatus
        open={showQuickAddProjectStatus}
        onOpenChange={setShowQuickAddProjectStatus}
        onStatusCreated={(newStatus) => {
          pendingStatusSelectRef.current = newStatus.status_id;
          setStatuses(prev => [...prev, newStatus]);
        }}
        statusType="project"
        showColorPicker={false}
        createStatus={async ({ name, statusType, isClosed, color }) =>
          createStatusAction({
            name,
            status_type: statusType,
            item_type: statusType,
            is_closed: isClosed,
            color,
          })
        }
        existingStatuses={statuses}
      />
    </>
  );
};

export default ProjectQuickAdd;
