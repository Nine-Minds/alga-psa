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
import { Input } from '@alga-psa/ui/components/Input';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { TagManager } from '@alga-psa/tags/components';
import { updateProject, getProjectStatuses } from '../actions/projectActions';
import { releaseAllProjectStaging } from '../actions/stagingActions';
import { isStockConflictResult } from '@alga-psa/inventory/lib/stockConflict';
import { loadServiceOptions } from '../lib/serviceOptions';
import { timeEntryServiceChoices, type TimeEntryServiceChoice } from '@alga-psa/core';
import { getAllUsersBasic, getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { useClientIntegration } from '../context/ClientIntegrationContext';
import { findTagsByEntityId, isTagActionError } from '@alga-psa/tags/actions';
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
  
  const [project, setProject] = useState<IProject>(initialProject);
  const isVisible = (field: typeof EDITABLE_PROJECT_FIELDS[number]) => Object.hasOwn(initialProject, field);
  const showContact = isVisible('contact_name_id');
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
  const [showClientPortalConfig, setShowClientPortalConfig] = useState(false);
  // Status column edits are staged inside the editor and written by Save Changes.
  const statusSettingsRef = useRef<ProjectTaskStatusSettingsHandle>(null);

  // TagContext is available if needed for tag-related features in the future
  // const { tags } = useTags();

  useEffect(() => {
    const fetchData = async () => {
      try {
        const [allUsers, projectStatusesResult, projectTagsData, servicesResponse] = await Promise.all([
          getAllUsersBasic(),
          getProjectStatuses(),
          initialProject.project_id ? findTagsByEntityId(initialProject.project_id, 'project') : Promise.resolve([]),
          loadServiceOptions()
        ]);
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
  }, [initialProject.project_id]);

  useEffect(() => {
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
    if (showContact) fetchContacts();
  }, [project.client_id, showContact, getContactsByClient, getAllContacts]);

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
    if (isVisible('project_name') && !project.project_name?.trim()) {
      errors.push(t('fields.projectName', 'Project name'));
    }
    if (isVisible('status') && !project.status) {
      errors.push(t('fields.status', 'Status'));
    }
    if (isVisible('client_id') && !project.client_id) {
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

      // An omitted field is outside this editor’s projection. Send only visible edits.
      const changes = Object.fromEntries(EDITABLE_PROJECT_FIELDS.flatMap(field =>
        isVisible(field) && !Object.is(project[field], initialProject[field]) ? [[field, project[field]]] : []
      ));
      if (Object.keys(changes).length === 0) {
        onSave(initialProject);
        return;
      }
      const updatedProject = await updateProject(project.project_id, changes);
      if (isReturnedActionError(updatedProject)) {
        handleError(getErrorMessage(updatedProject));
        return;
      }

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
            <span className="flex gap-2">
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

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    setProject(prev => ({
      ...prev,
      [name]: value,
    }));
    setHasChanges(true);
    clearErrorIfSubmitted();
  };

  const handleClientSelect = (clientId: string | null) => {
    setProject(prev => ({
      ...prev,
      client_id: clientId || '',
      // Reset contact when client changes
      ...(showContact ? { contact_name_id: null, contact_name: null } : {}),
    }));
    setHasChanges(true);
    clearErrorIfSubmitted();
  };

  return (
    <div className="p-4 w-full max-w-[480px] mx-auto">
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        {hasAttemptedSubmit && validationErrors.length > 0 && (
          <Alert variant="destructive">
            <AlertDescription>
              <p className="font-medium mb-2">{t('projectEdit.validationTitle', 'Please fill in the required fields:')}</p>
              <ul className="list-disc list-inside space-y-1">
                {validationErrors.map((err, index) => (
                  <li key={index}>{err}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        <div className="space-y-3">
          {isVisible('project_name') && (<div>
            <label htmlFor="project_name" className="block text-sm font-medium text-gray-700 mb-1">
              {t('projectEdit.projectNameLabel', 'Project name *')}
            </label>
            <TextArea
              id="project_name"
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
            <label htmlFor="description" className="block text-sm font-medium text-gray-700 mb-1">
              {t('fields.description', 'Description')}
            </label>
            <TextArea
              id="description"
              name="description"
              value={project.description || ''}
              onChange={handleInputChange}
              placeholder={t('projectEdit.descriptionPlaceholder', 'Enter project description...')}
              className="w-full text-sm p-2 border border-gray-300 rounded-md resize-none focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))]"
              rows={3}
            />
          </div>)}

          {isVisible('status') && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-1">{t('projectEdit.statusLabel', 'Status *')}</label>
            <CustomSelect
              value={project.status}
              onValueChange={(value) => {
                setProject(prev => ({ ...prev, status: value }));
                setHasChanges(true);
                clearErrorIfSubmitted();
              }}
              options={statuses.map((status): SelectOption => ({
                value: status.status_id,
                label: status.name
              }))}
              placeholder={t('projectEdit.statusPlaceholder', 'Select status')}
              className={hasAttemptedSubmit && !project.status ? 'ring-1 ring-red-500' : ''}
            />
          </div>)}

          {isVisible('client_id') && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {t('quickAdd.clientLabel', 'Client *')}
            </label>
            <ClientPicker
              id='client-picker'
              selectedClientId={project.client_id}
              onSelect={handleClientSelect}
              filterState="all"
              onFilterStateChange={() => {}}
              clientTypeFilter="all"
              onClientTypeFilterChange={() => {}}
              className={hasAttemptedSubmit && !project.client_id ? 'ring-1 ring-red-500 rounded-md' : ''}
            />
          </div>)}

          {showContact && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-1">{t('projectEdit.contactLabel', 'Contact')}</label>
            <CustomSelect
              value={project.contact_name_id || ''}
              onValueChange={(value) => {
                setProject(prev => ({ ...prev, contact_name_id: value }));
                setHasChanges(true);
                clearErrorIfSubmitted();
              }}
              options={contacts}
              placeholder={t('projectEdit.contactPlaceholder', 'Select contact')}
            />
          </div>)}

          {isVisible('assigned_to') && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {t('fields.projectManager', 'Project manager')}
            </label>
            <UserPicker
              value={project.assigned_to || ''}
              onValueChange={(value) => {
                setProject(prev => ({ ...prev, assigned_to: value || null }));
                setHasChanges(true);
                clearErrorIfSubmitted();
              }}
              users={users}
              getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
              size="sm"
              labelStyle="none"
              buttonWidth="full"
            />
          </div>)}

          {isVisible('budgeted_hours') && (<div>
            <label htmlFor="budgeted_hours" className="block text-sm font-medium text-gray-700 mb-1">
              {t('projectEdit.budgetedHoursLabel', 'Budgeted hours')}
            </label>
            <Input
              id="budgeted_hours"
              name="budgeted_hours"
              type="number"
              // Convert from minutes to hours for display
              value={project.budgeted_hours ? (project.budgeted_hours / 60).toString() : ''}
              onChange={(e) => {
                const { name, value } = e.target;
                // Only allow numbers and decimal point, prevent 'e'
                if (value === '' || (/^\d*\.?\d*$/.test(value) && !value.includes('e'))) {
                  const hoursValue = parseFloat(value);
                  const minutesValue = value ? Math.round(hoursValue * 60) : null; // Store null if empty
                  setProject(prev => ({
                    ...prev,
                    // Convert from hours to minutes for storage
                    [name]: minutesValue,
                  }));
                  setHasChanges(true);
                  clearErrorIfSubmitted();
                }
              }}
              onKeyDown={(e) => {
                // Prevent 'e' character from being entered
                if (e.key === 'e' || e.key === 'E') {
                  e.preventDefault();
                }
              }}
              min="0"
              step="0.25" // Allow quarter-hour increments
              placeholder={t('projectEdit.budgetedHoursPlaceholder', 'Enter budgeted hours')}
            />
          </div>)}

          {isVisible('service_id') && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {t('projectEdit.serviceLabel', 'Default service (for time entries)')}
            </label>
            <CustomSelect
              id="project-service-select"
              value={project.service_id || ''}
              onValueChange={(value) => {
                setProject(prev => ({ ...prev, service_id: value || null }));
                setHasChanges(true);
                clearErrorIfSubmitted();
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
            <p className="text-xs text-gray-500 mt-1">
              {t('projectEdit.serviceHelp', 'Used for time entries on this project when neither the task nor its phase sets a service.')}
            </p>
          </div>)}

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">{t('projectEdit.tagsLabel', 'Tags')}</label>
            <TagManager
              id="project-tags-edit"
              entityId={project.project_id}
              entityType="project"
              initialTags={projectTags}
              onTagsChange={(tags) => {
                console.log('Tags changed in ProjectDetailsEdit:', tags);
                setProjectTags(tags);
                setHasChanges(true);
              }}
              useInlineInput={true}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            {isVisible('start_date') && (<div>
              <label htmlFor="start_date" className="block text-sm font-medium text-gray-700 mb-1">
                {t('fields.startDate', 'Start date')}
              </label>
              <DatePicker
                id="start_date"
                value={project.start_date ? new Date(project.start_date) : undefined}
                onChange={(date) => {
                  setProject(prev => ({
                    ...prev,
                    start_date: date || null,
                  }));
                  setHasChanges(true);
                  clearErrorIfSubmitted();
                }}
                placeholder={t('projectEdit.startDatePlaceholder', 'Select start date')}
              />
            </div>)}

            {isVisible('end_date') && (<div>
              <label htmlFor="end_date" className="block text-sm font-medium text-gray-700 mb-1">
                {t('fields.endDate', 'End date')}
              </label>
              <DatePicker
                id="end_date"
                value={project.end_date ? new Date(project.end_date) : undefined}
                onChange={(date) => {
                  setProject(prev => ({
                    ...prev,
                    end_date: date || null,
                  }));
                  setHasChanges(true);
                  clearErrorIfSubmitted();
                }}
                placeholder={t('projectEdit.endDatePlaceholder', 'Select end date')}
              />
            </div>)}
          </div>

          {isVisible('is_inactive') && (<div className="flex items-center space-x-2">
            <span className={`px-2 py-1 rounded text-sm ${project.is_inactive ? 'text-gray-800' : 'text-gray-800'}`}>
              {project.is_inactive
                ? t('common:status.inactive', 'Inactive')
                : t('common:status.active', 'Active')}
            </span>
            <Switch
              id="is_inactive"
              checked={!project.is_inactive}
              onCheckedChange={(checked) => {
                setProject(prev => ({ ...prev, is_inactive: !checked }));
                setHasChanges(true);
                clearErrorIfSubmitted();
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
          {isVisible('client_portal_config') && (<div className="border-t pt-4 mt-4">
            <button
              type="button"
              onClick={() => setShowClientPortalConfig(!showClientPortalConfig)}
              className="flex items-center gap-2 text-sm font-medium text-gray-700 hover:text-gray-900"
            >
              {showClientPortalConfig ? (
                <ChevronDown className="h-4 w-4" />
              ) : (
                <ChevronRight className="h-4 w-4" />
              )}
              <Settings className="h-4 w-4" />
              <span>{t('projectEdit.clientPortalVisibility', 'Client portal visibility')}</span>
            </button>
            {showClientPortalConfig && (
              <div className="mt-3">
                <ClientPortalConfigEditor
                  config={project.client_portal_config || DEFAULT_CLIENT_PORTAL_CONFIG}
                  onChange={(config) => {
                    setProject(prev => ({ ...prev, client_portal_config: config }));
                    setHasChanges(true);
                  }}
                  disabled={isSubmitting}
                />
              </div>
            )}
          </div>)}
        </div>

        <DrawerFooter className="gap-3">
          <Dialog
            isOpen={showCancelConfirm}
            onClose={() => setShowCancelConfirm(false)}
            title={t('projectEdit.unsavedTitle', 'Unsaved changes')}
            id="cancel-confirm-dialog"
            className="max-w-md"
            draggable={false}
            footer={
              <div className="flex justify-end space-x-3">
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
            <p className="mb-4">{t('projectEdit.unsavedMessage', 'You have unsaved changes. Are you sure you want to cancel?')}</p>
          </Dialog>

          <Dialog
            isOpen={showSaveConfirm}
            onClose={() => setShowSaveConfirm(false)}
            title={t('common:actions.saveChanges')}
            id="save-confirm-dialog"
            className="max-w-md"
            draggable={false}
            footer={
              <div className="flex justify-end space-x-3">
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
            <p className="mb-4">{t('projectEdit.saveMessage', 'Are you sure you want to save your changes and close the drawer?')}</p>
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
