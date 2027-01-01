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
import { searchProjectClientsForPicker, getProjectEditAccess, getProjectContactOptions, updateProject, getProjectStatuses } from '../actions/projectActions';
import { releaseAllProjectStaging } from '../actions/stagingActions';
import { isStockConflictResult } from '@alga-psa/inventory/lib/stockConflict';
import { loadServiceOptions } from '../lib/serviceOptions';
import { timeEntryServiceChoices, type TimeEntryServiceChoice } from '@alga-psa/core';
import { getAllUsersBasic, getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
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
  // Initialize tag permissions for project tags
  useTagPermissions(['project']);
  
  const [project, setProject] = useState<IProject>(initialProject);
  const canSelectClient = Object.hasOwn(initialProject, 'client_id') && initialProject.client_id !== null;
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('all');
  const [editAccess, setEditAccess] = useState<{ projectId: string; restrictedFields: string[] } | null>(null);
  const restrictedFields = editAccess?.projectId === initialProject.project_id ? editAccess.restrictedFields : null;
  const isRestricted = (field: keyof IProject) => !restrictedFields || restrictedFields.includes(field);
  const isVisible = (field: typeof EDITABLE_PROJECT_FIELDS[number]) => Object.hasOwn(initialProject, field);
  // Edit access describes the assignment field. Detail hydration may omit the current contact.
  const canEditContact = canSelectClient && !isRestricted('contact_name_id');
  const showContact = canSelectClient && (canEditContact || isVisible('contact_name_id'));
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
    let cancelled = false;
    void (async () => {
      try {
        const result = await getProjectEditAccess(initialProject.project_id);
        if (cancelled) return;
        if (isReturnedActionError(result)) {
          handleError(getErrorMessage(result));
          return;
        }
        setEditAccess({ projectId: initialProject.project_id, restrictedFields: result.restrictedFields });
      } catch (error) {
        if (!cancelled) handleError(error);
      }
    })();
    return () => { cancelled = true; };
  }, [initialProject.project_id]);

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
    setContacts([]);
    if (!canEditContact || !project.client_id) return;
    let cancelled = false;
    void (async () => {
      try {
        const options = await getProjectContactOptions(project.client_id);
        if (!cancelled) setContacts(options.map(({ contact_name_id, full_name }) => ({
          value: contact_name_id,
          label: full_name,
        })));
      } catch (error) {
        if (!cancelled) console.error('Error fetching contacts:', error);
      }
    })();
    return () => { cancelled = true; };
  }, [project.client_id, canEditContact]);

  const clearErrorIfSubmitted = () => {
    if (hasAttemptedSubmit) {
      setValidationErrors([]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restrictedFields || isSubmitting) return;
    setHasAttemptedSubmit(true);

    // Validate required fields
    const errors: string[] = [];
    if (project.project_name !== initialProject.project_name && !project.project_name?.trim()) {
      errors.push(t('fields.projectName', 'Project name'));
    }
    if (project.status !== initialProject.status && !project.status) {
      errors.push(t('fields.status', 'Status'));
    }
    if (canSelectClient && !project.client_id) {
      errors.push(t('projectList.columns.client', 'Client'));
    }

    if (errors.length > 0) {
      setValidationErrors(errors);
      return;
    }

    setValidationErrors([]);
    setIsSubmitting(true);

    try {
      const patch = Object.fromEntries(EDITABLE_PROJECT_FIELDS
        .filter((field) => !isRestricted(field)
          && (field === 'contact_name_id' ? canEditContact : isVisible(field))
          && !Object.is(project[field], initialProject[field]))
        .map((field) => [field, project[field]]));
      const statusChanges = statusSettingsRef.current?.getPendingChanges();
      const updatedProject = await updateProject(project.project_id, patch, statusChanges);
      if (isReturnedActionError(updatedProject)) {
        handleError(getErrorMessage(updatedProject));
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
      ...(canEditContact && prev.contact_name_id !== undefined
        ? { contact_name_id: null, contact_name: null } : {}),
    }));
    setHasChanges(true);
    clearErrorIfSubmitted();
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
              name="project_name"
              disabled={isRestricted('project_name')}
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
              name="description"
              disabled={isRestricted('description')}
              value={project.description || ''}
              onChange={handleInputChange}
              placeholder={t('projectEdit.descriptionPlaceholder', 'Enter project description...')}
              className="w-full text-sm p-2 border border-gray-300 rounded-md resize-none focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))]"
              rows={3}
            />
          </div>)}

          {isVisible('status') && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">{t('projectEdit.statusLabel', 'Status *')}</label>
            <CustomSelect
              value={project.status}
              disabled={isRestricted('status')}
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

          {canSelectClient && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">
              {t('quickAdd.clientLabel', 'Client *')}
            </label>
            <ClientPicker
              id='client-picker'
              disabled={isRestricted('client_id')}
              searchClients={searchProjectClientsForPicker}
              selectedClientId={project.client_id}
              onSelect={handleClientSelect}
              filterState={clientFilterState}
              onFilterStateChange={setClientFilterState}
              clientTypeFilter="all"
              onClientTypeFilterChange={() => {}}
              className={hasAttemptedSubmit && !project.client_id ? 'ring-1 ring-red-500 rounded-md' : ''}
            />
          </div>)}

          {showContact && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">{t('projectEdit.contactLabel', 'Contact')}</label>
            <CustomSelect
              value={project.contact_name_id}
              disabled={isRestricted('contact_name_id')}
              onValueChange={(value) => {
                setProject(prev => ({ ...prev, contact_name_id: value || null }));
                setHasChanges(true);
                clearErrorIfSubmitted();
              }}
              options={[{ value: '', label: t('projectList.noContact', 'No contact') }, ...contacts]}
              placeholder={t('projectEdit.contactPlaceholder', 'Select contact')}
            />
          </div>)}

          {isVisible('assigned_to') && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">
              {t('fields.projectManager', 'Project manager')}
            </label>
            <UserPicker
              value={project.assigned_to || ''}
              disabled={isRestricted('assigned_to')}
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
            <label htmlFor="budgeted_hours" className="block text-sm font-medium text-gray-700 mb-label">
              {t('projectEdit.budgetedHoursLabel', 'Budgeted hours')}
            </label>
            <NumericInput
              id="budgeted_hours"
              name="budgeted_hours"
              disabled={isRestricted('budgeted_hours')}
              min={0}
              step={0.25}
              // Stored in minutes; an empty field is stored as null
              value={project.budgeted_hours ? project.budgeted_hours / 60 : undefined}
              onChange={(hours) => {
                setProject(prev => ({
                  ...prev,
                  budgeted_hours: hours === undefined ? null : Math.round(hours * 60),
                }));
                setHasChanges(true);
                clearErrorIfSubmitted();
              }}
            />
          </div>)}

          {isVisible('service_id') && (<div>
            <label className="block text-sm font-medium text-gray-700 mb-label">
              {t('projectEdit.serviceLabel', 'Default service (for time entries)')}
            </label>
            <CustomSelect
              id="project-service-select"
              disabled={isRestricted('service_id')}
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
                disabled={isRestricted('start_date')}
                value={project.start_date ? new Date(project.start_date) : undefined}
                onChange={(date) => {
                  setProject(prev => ({
                    ...prev,
                    start_date: date || null,
                  }));
                  setHasChanges(true);
                  clearErrorIfSubmitted();
                }}
              />
            </div>)}

            {isVisible('end_date') && (<div>
              <label htmlFor="end_date" className="block text-sm font-medium text-gray-700 mb-label">
                {t('fields.endDate', 'End date')}
              </label>
              <DatePicker
                id="end_date"
                disabled={isRestricted('end_date')}
                value={project.end_date ? new Date(project.end_date) : undefined}
                onChange={(date) => {
                  setProject(prev => ({
                    ...prev,
                    end_date: date || null,
                  }));
                  setHasChanges(true);
                  clearErrorIfSubmitted();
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
              disabled={isRestricted('is_inactive')}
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
            {showClientPortalConfig && (
              <div className="mt-block">
                <ClientPortalConfigEditor
                  config={project.client_portal_config || DEFAULT_CLIENT_PORTAL_CONFIG}
                  onChange={(config) => {
                    setProject(prev => ({ ...prev, client_portal_config: config }));
                    setHasChanges(true);
                  }}
                  disabled={isSubmitting || isRestricted('client_portal_config')}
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
            saveDisabled={!restrictedFields}
            onSave={() => setShowSaveConfirm(true)}
          />
        </DrawerFooter>
      </form>
    </div>
  );
};

export default ProjectDetailsEdit;
