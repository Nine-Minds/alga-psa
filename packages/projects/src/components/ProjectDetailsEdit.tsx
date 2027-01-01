'use client';

import React, { useState, useEffect, useRef } from 'react';
import { IProject } from '@alga-psa/types';
import { IStatus } from '@alga-psa/types';
import { IUser } from '@shared/interfaces/user.interfaces';
import { ITag } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Switch } from '@alga-psa/ui/components/Switch';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { TagManager } from '@alga-psa/tags/components';
import { updateProject, getProjectStatuses, getAuthorizedProjectTags, getAuthorizedProjectTagSuggestions } from '../actions/projectActions';
import { releaseAllProjectStaging } from '../actions/stagingActions';
import { isStockConflictResult } from '@alga-psa/inventory/lib/stockConflict';
import { loadServiceOptions } from '../lib/serviceOptions';
import { timeEntryServiceChoices, type TimeEntryServiceChoice } from '@alga-psa/core';
import { getAllUsersBasic, getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { useClientIntegration } from '../context/ClientIntegrationContext';
import { isTagActionError } from '@alga-psa/tags/actions';
import { useTagPermissions } from '@alga-psa/tags/hooks';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import {
  ProjectTaskStatusSettings,
  type ProjectTaskStatusSettingsHandle,
} from './settings/projects/ProjectTaskStatusSettings';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { DrawerFooter } from '@alga-psa/ui/components/Drawer';
import ClientPortalConfigEditor from './ClientPortalConfigEditor';
import { DEFAULT_CLIENT_PORTAL_CONFIG } from '@alga-psa/types';
import { ChevronDown, ChevronRight, Settings } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { invalidateReferenceList } from '@alga-psa/ui/lib/referenceData';

interface ProjectDetailsEditProps {
  initialProject: IProject;
  onSave: (updatedProject: IProject) => void;
  onCancel: () => void;
  onChange?: () => void;
}

const EDITABLE_PROJECT_FIELDS = [
  'project_name', 'description', 'client_id', 'start_date', 'end_date',
  'assigned_to', 'contact_name_id', 'is_inactive', 'status', 'budgeted_hours',
  'client_portal_config', 'service_id',
] as const;

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

const ProjectDetailsEdit: React.FC<ProjectDetailsEditProps> = ({
  initialProject,
  onSave,
  onCancel,
}) => {
  const { t } = useTranslation(['features/projects', 'common']);
  const { getContactsByClient, getAllContacts } = useClientIntegration();
  // Initialize tag permissions for project tags
  useTagPermissions(['project']);
  
  const [changes, setChanges] = useState<Partial<IProject>>({});
  const project = { ...initialProject, ...changes };
  const isVisible = (field: typeof EDITABLE_PROJECT_FIELDS[number]) => Object.hasOwn(initialProject, field);
  const canEdit = (field: keyof IProject) => !initialProject.hiddenEditFields?.includes(field);
  const canEditClient = canEdit('client_id');
  const canEditContact = isVisible('contact_name_id') && canEdit('contact_name_id');
  const canEditManager = canEdit('assigned_to');
  const canEditStatus = canEdit('status');
  const nameRequired = isVisible('project_name') && canEdit('project_name') && !project.project_name?.trim();
  const statusRequired = isVisible('status') && canEditStatus && !project.status;
  const clientRequired = isVisible('client_id') && canEditClient && !project.client_id;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);
  const [showSaveConfirm, setShowSaveConfirm] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [contacts, setContacts] = useState<{ value: string; label: string }[]>([]);
  const [users, setUsers] = useState<IUser[]>([]);
  const [statuses, setStatuses] = useState<IStatus[]>([]);
  const [services, setServices] = useState<TimeEntryServiceChoice[]>([]);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [projectTags, setProjectTags] = useState<ITag[]>([]);
  const [availableProjectTags, setAvailableProjectTags] = useState<ITag[]>([]);
  const [showClientPortalConfig, setShowClientPortalConfig] = useState(false);
  // Status column edits are staged inside the editor and written by Save Changes.
  const statusSettingsRef = useRef<ProjectTaskStatusSettingsHandle>(null);

  // TagContext is available if needed for tag-related features in the future
  // const { tags } = useTags();

  useEffect(() => {
    const fetchData = async () => {
      try {
        const [allUsers, projectStatusesResult, projectTagsData, projectTagSuggestions, servicesResponse] = await Promise.all([
          canEditManager ? getAllUsersBasic() : Promise.resolve([]),
          canEditStatus ? getProjectStatuses() : Promise.resolve([]),
          initialProject.project_id ? getAuthorizedProjectTags([initialProject.project_id]) : Promise.resolve([]),
          getAuthorizedProjectTagSuggestions(),
          loadServiceOptions()
        ]);
        setAvailableProjectTags(projectTagSuggestions);
        setUsers(allUsers);
        setServices(servicesResponse);
        if (isActionPermissionError(projectStatusesResult)) {
          handleError(projectStatusesResult.permissionError);
          return;
        }
        setStatuses(projectStatusesResult);
        if (isTagActionError(projectTagsData)) {
          console.error('Error fetching project tags:', projectTagsData);
          setProjectTags([]);
        } else {
          setProjectTags(projectTagsData);
        }
      } catch (error) {
        console.error('Error fetching data:', error);
      }
    };
    fetchData();
  }, [initialProject.project_id, canEditManager, canEditStatus]);

  useEffect(() => {
    if (!canEditContact) return;
    const fetchContacts = async () => {
      try {
        const contactsData = project.client_id 
          ? await getContactsByClient(project.client_id)
          : await getAllContacts();
          setContacts(contactsData.map((contact): { value: string; label: string } => ({
            value: contact.contact_name_id,
            label: contact.full_name
        })));
      } catch (error) {
        console.error('Error fetching contacts:', error);
        setContacts([]);
      }
    };
    fetchContacts();
  }, [project.client_id, canEditContact, getContactsByClient, getAllContacts]);

  const clearErrorIfSubmitted = () => {
    if (hasAttemptedSubmit) {
      setValidationErrors([]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setHasAttemptedSubmit(true);

    // Validate required fields
    const errors: string[] = [];
    if (nameRequired) {
      errors.push(t('fields.projectName', 'Project name'));
    }
    if (statusRequired) {
      errors.push(t('fields.status', 'Status'));
    }
    if (clientRequired) {
      errors.push(t('projectList.columns.client', 'Client'));
    }

    if (errors.length > 0) {
      setValidationErrors(errors);
      return;
    }

    setValidationErrors([]);
    setIsSubmitting(true);

    try {
      // Staged status column changes first: a failure there keeps the drawer
      // open with its toast instead of silently dropping them on close.
      const statusesCommitted = await statusSettingsRef.current?.commitPendingChanges();
      if (statusesCommitted === false) {
        return;
      }

      // An omitted field is outside this editor’s projection. Send only edits to fields it may change.
      if (Object.keys(changes).length === 0) {
        onSave(initialProject);
        return;
      }
      const updatedProject = await updateProject(project.project_id, changes);
      if (isReturnedActionError(updatedProject)) {
        handleError(updatedProject);
        return;
      }

      invalidateReferenceList('projectsWithPhases');

      toast.success(t('projectEdit.updatedSuccess', 'Project updated successfully'));
      if ((updatedProject.products_moved_to_hold ?? 0) > 0) {
        toast(t('materials.productsMovedToHoldOnClose', '{{count}} linked product(s) moved to On hold because their billing event was canceled.', {
          count: updatedProject.products_moved_to_hold,
        }), { icon: '⚠️' });
      }
      const activeStagingClaims = updatedProject.active_staging_claims ?? 0;
      if (activeStagingClaims > 0) {
        const projectId = project.project_id;
        toast((toastInstance) => (
          <span className="flex flex-col gap-2" id="project-close-staging-claims">
            {t('staging.closeWarning', '{{count}} reserved or staged item(s) still hold stock for this project.', { count: activeStagingClaims })}
            <span className="flex gap-toolbar">
              <Button
                id="project-close-release-staging"
                size="sm"
                onClick={async () => {
                  toast.dismiss(toastInstance.id);
                  const released = await releaseAllProjectStaging(projectId);
                  if (isReturnedActionError(released) || isStockConflictResult(released)) {
                    handleError(getErrorMessage(released));
                    return;
                  }
                  toast.success(t('staging.releasedAll', 'Released {{count}} item(s). The stock is free again.', { count: released.released }));
                }}
              >
                {t('staging.releaseAll', 'Release all reserved and staged')}
              </Button>
              <Button id="project-close-keep-staging" size="sm" variant="outline" onClick={() => toast.dismiss(toastInstance.id)}>
                {t('staging.keepClaims', 'Keep them')}
              </Button>
            </span>
          </span>
        ), { duration: 30000, icon: '⚠️' });
      }
      onSave(updatedProject);
    } catch (error) {
      const errorMessage = error instanceof Error
        ? error.message
        : t('projectEdit.updateError', 'Failed to update project');
      setValidationErrors([errorMessage]);
      handleError(error, t('projectEdit.updateError', 'Failed to update project'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const editFields = (patch: Partial<IProject>) => {
    const permitted = Object.fromEntries(Object.entries(patch).filter(([field]) => canEdit(field as keyof IProject)));
    setChanges(prev => ({ ...prev, ...permitted }));
    setHasChanges(true);
    clearErrorIfSubmitted();
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    editFields({ [e.target.name]: e.target.value });
  };

  const handleClientSelect = (clientId: string | null) => {
    if (!canEditContact) return;
    editFields({ client_id: clientId || '', contact_name_id: null });
  };

  return (
    <div className="mx-auto w-full max-w-[480px]">
      <form onSubmit={handleSubmit} className="space-y-field" noValidate>
        {hasAttemptedSubmit && validationErrors.length > 0 && (
          <Alert variant="destructive">
            <AlertDescription>
              <p className="font-medium mb-head">{t('projectEdit.validationTitle', 'Please fill in the required fields:')}</p>
              <ul className="list-disc list-inside space-y-fact">
                {validationErrors.map((err, index) => (
                  <li key={index}>{err}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        <div className="space-y-field">
          {isVisible('project_name') && (<div>
            <label htmlFor="project_name" className="block text-sm font-medium text-gray-700 mb-label">
              {t('projectEdit.projectNameLabel', 'Project name *')}
            </label>
            <TextArea
              id="project_name"
              disabled={!canEdit('project_name')}
              name="project_name"
              value={project.project_name}
              onChange={handleInputChange}
              placeholder={t('projectEdit.projectNamePlaceholder', 'Enter project name...')}
              className={`w-full text-base font-medium p-2 border rounded-md resize-none focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] ${
                hasAttemptedSubmit && !project.project_name?.trim() ? 'border-destructive' : 'border-gray-300'
              }`}
              rows={1}
              required
            />
          </div>)}

          {isVisible('description') && (<div>
            <label htmlFor="description" className="block text-sm font-medium text-gray-700 mb-label">
              {t('fields.description', 'Description')}
            </label>
            <TextArea
              id="description"
              disabled={!canEdit('description')}
              name="description"
              value={project.description || ''}
              onChange={handleInputChange}
              placeholder={t('projectEdit.descriptionPlaceholder', 'Enter project description...')}
              className="w-full text-sm p-2 border border-gray-300 rounded-md resize-none focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))]"
              rows={3}
            />
          </div>)}

          {isVisible('status') && canEditStatus && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">{t('projectEdit.statusLabel', 'Status *')}</label>
            <CustomSelect
              value={project.status}
              onValueChange={(value) => {
                editFields({ status: value });
              }}
              options={statuses.map((status): SelectOption => ({
                value: status.status_id,
                label: status.name
              }))}
              placeholder={t('projectEdit.statusPlaceholder', 'Select status')}
              className={hasAttemptedSubmit && !project.status ? 'ring-1 ring-red-500' : ''}
            />
          </div>)}

          {isVisible('client_id') && canEditClient && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">
              {t('quickAdd.clientLabel', 'Client *')}
            </label>
            <ClientPicker
              id='client-picker'
              selectedClientId={project.client_id}
              disabled={!canEditContact}
              onSelect={handleClientSelect}
              filterState="all"
              onFilterStateChange={() => {}}
              clientTypeFilter="all"
              onClientTypeFilterChange={() => {}}
              className={hasAttemptedSubmit && !project.client_id ? 'ring-1 ring-red-500 rounded-md' : ''}
            />
            {!canEditContact && (
              <p className="mt-help text-sm text-muted-foreground">
                {t('projectEdit.clientChangeRequiresContactAccess', 'Changing the client requires access to the project contact.')}
              </p>
            )}
          </div>)}

          {isVisible('contact_name_id') && canEditContact && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">{t('projectEdit.contactLabel', 'Contact')}</label>
            <CustomSelect
              value={project.contact_name_id || ''}
              onValueChange={(value) => {
                editFields({ contact_name_id: value || null });
              }}
              options={contacts}
              placeholder={t('projectEdit.contactPlaceholder', 'Select contact')}
            />
          </div>)}

          {isVisible('assigned_to') && canEditManager && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">
              {t('fields.projectManager', 'Project manager')}
            </label>
            <UserPicker
              value={project.assigned_to || ''}
              onValueChange={(value) => {
                editFields({ assigned_to: value || null });
              }}
              users={users}
              getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
              size="sm"
              labelStyle="none"
              buttonWidth="full"
            />
          </div>)}

          {isVisible('budgeted_hours') && (<div>
            <label htmlFor="budgeted_hours" className="block text-sm font-medium text-gray-700 mb-label">
              {t('projectEdit.budgetedHoursLabel', 'Budgeted hours')}
            </label>
            <NumericInput
              id="budgeted_hours"
              disabled={!canEdit('budgeted_hours')}
              name="budgeted_hours"
              min={0}
              step={0.25}
              // Stored in minutes; an empty field is stored as null
              value={project.budgeted_hours ? project.budgeted_hours / 60 : undefined}
              onChange={(hours) => {
                editFields({ budgeted_hours: hours === undefined ? null : Math.round(hours * 60) });
              }}
            />
          </div>)}

          {isVisible('service_id') && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">
              {t('projectEdit.serviceLabel', 'Default service (for time entries)')}
            </label>
            <CustomSelect
              id="project-service-select"
              disabled={!canEdit('service_id')}
              value={project.service_id || ''}
              onValueChange={(value) => {
                editFields({ service_id: value || null });
              }}
              options={[
                { value: '', label: t('projectEdit.noService', 'No service') },
                ...timeEntryServiceChoices(services, project.service_id).map((service): SelectOption => ({
                  value: service.service_id,
                  label: service.service_name
                }))
              ]}
              placeholder={t('projectEdit.servicePlaceholder', 'Select default service')}
            />
            <p className="text-xs text-gray-500 mt-help">
              {t('projectEdit.serviceHelp', 'Used for time entries on this project when neither the task nor its phase sets a service.')}
            </p>
          </div>)}

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-label">{t('projectEdit.tagsLabel', 'Tags')}</label>
            <TagManager
              id="project-tags-edit"
              entityId={project.project_id}
              entityType="project"
              initialTags={projectTags}
              availableTags={availableProjectTags}
              onTagsChange={(tags) => {
                console.log('Tags changed in ProjectDetailsEdit:', tags);
                setProjectTags(tags);
                setHasChanges(true);
              }}
              useInlineInput={true}
            />
          </div>

          <div className="grid grid-cols-2 gap-field">
            {isVisible('start_date') && (<div>
              <label htmlFor="start_date" className="block text-sm font-medium text-gray-700 mb-label">
                {t('fields.startDate', 'Start date')}
              </label>
              <DatePicker
                id="start_date"
                disabled={!canEdit('start_date')}
                value={project.start_date ? new Date(project.start_date) : undefined}
                onChange={(date) => {
                  editFields({ start_date: date || null });
                }}
              />
            </div>)}

            {isVisible('end_date') && (<div>
              <label htmlFor="end_date" className="block text-sm font-medium text-gray-700 mb-label">
                {t('fields.endDate', 'End date')}
              </label>
              <DatePicker
                id="end_date"
                disabled={!canEdit('end_date')}
                value={project.end_date ? new Date(project.end_date) : undefined}
                onChange={(date) => {
                  editFields({ end_date: date || null });
                }}
              />
            </div>)}
          </div>

          {isVisible('is_inactive') && (<div className="flex items-center space-x-toolbar">
            <span className={`px-2 py-1 rounded text-sm ${project.is_inactive ? 'text-gray-800' : 'text-gray-800'}`}>
              {project.is_inactive
                ? t('common:status.inactive', 'Inactive')
                : t('common:status.active', 'Active')}
            </span>
            <Switch
              id="is_inactive"
              disabled={!canEdit('is_inactive')}
              checked={!project.is_inactive}
              onCheckedChange={(checked) => {
                editFields({ is_inactive: !checked });
              }}
            />
          </div>)}

          <div>
            <ProjectTaskStatusSettings
              ref={statusSettingsRef}
              projectId={project.project_id}
              onPendingChangesChange={(pending) => {
                if (pending) setHasChanges(true);
              }}
            />
          </div>

          {/* Client Portal Visibility - Expandable Section */}
          {isVisible('client_portal_config') && (<div className="border-t pt-field mt-block">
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
              <span>{t('projectEdit.clientPortalVisibility', 'Client portal visibility')}</span>
            </button>
            {showClientPortalConfig && canEdit('client_portal_config') && (
              <div className="mt-block">
                <ClientPortalConfigEditor
                  config={project.client_portal_config || DEFAULT_CLIENT_PORTAL_CONFIG}
                  onChange={(config) => {
                    editFields({ client_portal_config: config });
                  }}
                  disabled={isSubmitting}
                />
              </div>
            )}
          </div>)}
        </div>

        <DrawerFooter>
          <Dialog
            isOpen={showCancelConfirm}
            onClose={() => setShowCancelConfirm(false)}
            title={t('projectEdit.unsavedTitle', 'Unsaved changes')}
            id="cancel-confirm-dialog"
            className="max-w-md"
            draggable={false}
            footer={
              <div className="flex justify-end space-x-toolbar">
                <Button
                  id="cancel-button"
                  type="button"
                  variant="outline"
                  onClick={() => setShowCancelConfirm(false)}
                >
                  {t('projectEdit.continueEditing', 'Continue editing')}
                </Button>
                <Button
                  id="discard-button"
                  type="button"
                  onClick={() => {
                    setShowCancelConfirm(false);
                    onCancel();
                  }}
                >
                  {t('projectEdit.discardChanges', 'Discard changes')}
                </Button>
              </div>
            }
          >
            <p className="mb-block">{t('projectEdit.unsavedMessage', 'You have unsaved changes. Are you sure you want to cancel?')}</p>
          </Dialog>

          <Dialog
            isOpen={showSaveConfirm}
            onClose={() => setShowSaveConfirm(false)}
            title={t('common:actions.saveChanges')}
            id="save-confirm-dialog"
            className="max-w-md"
            draggable={false}
            footer={
              <div className="flex justify-end space-x-toolbar">
                <Button
                  id="continue-button"
                  type="button"
                  variant="outline"
                  onClick={() => setShowSaveConfirm(false)}
                >
                  {t('projectEdit.continueEditing', 'Continue editing')}
                </Button>
                <Button
                  id="save-and-close-button"
                  type="button"
                  onClick={(e) => {
                    setShowSaveConfirm(false);
                    handleSubmit(e);
                  }}
                >
                  {t('projectEdit.saveAndClose', 'Save and close')}
                </Button>
              </div>
            }
          >
            <p className="mb-block">{t('projectEdit.saveMessage', 'Are you sure you want to save your changes and close the drawer?')}</p>
          </Dialog>

          <FormActions
            id="project-edit"
            cancelId="cancel-button"
            saveId="save-button"
            mode="edit"
            isSaving={isSubmitting}
            onCancel={() => {
              if (hasChanges) {
                setShowCancelConfirm(true);
              } else {
                onCancel();
              }
            }}
            onSave={() => setShowSaveConfirm(true)}
          />
        </DrawerFooter>
      </form>
    </div>
  );
};

export default ProjectDetailsEdit;
