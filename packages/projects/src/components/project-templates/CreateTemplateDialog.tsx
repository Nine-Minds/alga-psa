'use client';

import React, { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Input } from '@alga-psa/ui/components/Input';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import type { IProject } from '@alga-psa/types';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { createTemplateFromProject, getTemplateCategories } from '../../actions/projectTemplateActions';
import { getProjects } from '../../actions/projectActions';
import { useTranslation } from 'react-i18next';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useUnsavedChangesGuard } from '../../lib/useUnsavedChangesGuard';

interface CreateTemplateDialogProps {
  onClose: () => void;
  onTemplateCreated?: (templateId: string) => void;
  initialProjectId?: string;
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

const DEFAULT_COPY_OPTIONS = {
  copyPhases: true,
  copyStatuses: true,
  copyTasks: true,
  copyAssignments: false,
  copyChecklists: true,
  copyServices: true
};

const CreateTemplateDialog: React.FC<CreateTemplateDialogProps> = ({ onClose, onTemplateCreated, initialProjectId }) => {
  const { t } = useTranslation(['features/projects', 'common']);
  const [projects, setProjects] = useState<IProject[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);

  const [formData, setFormData] = useState({
    project_id: initialProjectId || '',
    template_name: '',
    description: '',
    category: ''
  });

  const [copyOptions, setCopyOptions] = useState(DEFAULT_COPY_OPTIONS);

  // Dirty means the user authored a change away from the form's initial
  // state; loading projects/categories into the pickers does not count.
  const isDirty =
    formData.project_id !== (initialProjectId || '') ||
    formData.template_name !== '' ||
    formData.description !== '' ||
    formData.category !== '' ||
    (Object.keys(DEFAULT_COPY_OPTIONS) as Array<keyof typeof DEFAULT_COPY_OPTIONS>).some(
      (key) => copyOptions[key] !== DEFAULT_COPY_OPTIONS[key]
    );

  const guard = useUnsavedChangesGuard({
    isDirty,
    isSubmitting,
    onClose: () => {
      setHasAttemptedSubmit(false);
      onClose();
    },
  });

  useEffect(() => {
    const fetchData = async () => {
      try {
        console.log('Fetching projects and categories...');
        const [projectsResult, categoriesData] = await Promise.all([
          getProjects(),
          getTemplateCategories()
        ]);
        if (isActionPermissionError(projectsResult)) {
          handleError(projectsResult.permissionError);
          return;
        }
        if (isReturnedActionError(categoriesData)) {
          handleError(getErrorMessage(categoriesData));
          return;
        }
        console.log('Projects loaded:', projectsResult.length);
        console.log('Categories loaded:', categoriesData.length);
        setProjects(projectsResult);
        setCategories(categoriesData);
      } catch (error) {
        handleError(error, t('templates.create.loadFailed', 'Failed to load projects and categories'));
      }
    };
    fetchData();
  }, [t]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setHasAttemptedSubmit(true);

    if (!formData.project_id || !formData.template_name.trim()) {
      return;
    }

    setIsSubmitting(true);

    try {
      const templateId = await createTemplateFromProject(
        formData.project_id,
        {
          template_name: formData.template_name,
          description: formData.description || undefined,
          category: formData.category || undefined
        },
        copyOptions
      );
      if (isReturnedActionError(templateId)) {
        handleError(getErrorMessage(templateId));
        return;
      }

      toast.success(t('templates.create.createdSuccess', 'Template created successfully'));

      if (onTemplateCreated) {
        onTemplateCreated(templateId);
      }

      onClose();
    } catch (error) {
      handleError(error, t('templates.create.createFailed', 'Failed to create template'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const footer = (
    <div className="flex w-full justify-between gap-toolbar">
      <Button
        id="cancel-button"
        variant="ghost"
        onClick={guard.requestClose}
        disabled={isSubmitting}
      >
        {t('common:actions.cancel', 'Cancel')}
      </Button>
      <Button
        id="create-button"
        type="button"
        disabled={isSubmitting}
        className={!formData.project_id || !formData.template_name.trim() ? 'opacity-50' : ''}
        onClick={() => (document.getElementById('create-template-dialog-form') as HTMLFormElement | null)?.requestSubmit()}
      >
        {isSubmitting
          ? t('templates.create.creating', 'Creating...')
          : t('templates.create.create', 'Create template')}
      </Button>
    </div>
  );

  return (
    <Dialog
      isOpen={true}
      onClose={guard.requestClose}
      title={t('templates.create.title', 'Create template from project')}
      className="max-w-[600px]"
      footer={footer}
    >
      <DialogContent>
        <form id="create-template-dialog-form" onSubmit={handleSubmit} className="flex flex-col">
          <div className="space-y-field">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-label">
                {t('templates.create.sourceProjectLabel', 'Source project *')}
              </label>
              <CustomSelect
                id="source-project"
                value={formData.project_id}
                onValueChange={(value) => setFormData({ ...formData, project_id: value })}
                options={projects.map(p => ({
                  value: p.project_id,
                  label: `${p.project_name} (${p.wbs_code})`
                }))}
                placeholder={t('templates.create.sourceProjectPlaceholder', 'Select a project')}
                className={hasAttemptedSubmit && !formData.project_id ? 'ring-1 ring-red-500' : ''}
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-label">
                {t('templates.create.templateNameLabel', 'Template name *')}
              </label>
              <Input
                id="template-name"
                value={formData.template_name}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setFormData({ ...formData, template_name: e.target.value })
                }
                placeholder={t('templates.create.templateNamePlaceholder', 'Enter template name')}
                className={hasAttemptedSubmit && !formData.template_name.trim() ? 'ring-1 ring-red-500' : ''}
                autoFocus
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-label">
                {t('templates.create.descriptionLabel', 'Description')}
              </label>
              <TextArea
                id="template-description"
                value={formData.description}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                  setFormData({ ...formData, description: e.target.value })
                }
                placeholder={t('templates.create.descriptionPlaceholder', 'Enter template description')}
                rows={3}
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-label">
                {t('templates.create.categoryLabel', 'Category')}
              </label>
              <Input
                id="template-category"
                value={formData.category}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setFormData({ ...formData, category: e.target.value })
                }
                placeholder={t('templates.create.categoryPlaceholder', 'e.g., Software development, Network setup')}
                list="category-suggestions"
              />
              <datalist id="category-suggestions">
                {categories.map(cat => (
                  <option key={cat} value={cat} />
                ))}
              </datalist>
            </div>

            <div className="border-t pt-field mt-field">
              <label className="block text-sm font-medium text-gray-700 mb-label">
                {t('templates.create.whatToInclude', 'What to include from the project:')}
              </label>
              <div className="space-y-field">
                <Checkbox
                  id="copy-phases"
                  label={t('templates.create.copyPhases', 'Copy project phases')}
                  checked={copyOptions.copyPhases}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyPhases: e.target.checked })}
                />
                <Checkbox
                  id="copy-statuses"
                  label={t('templates.create.copyStatuses', 'Copy project columns/statuses')}
                  checked={copyOptions.copyStatuses}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyStatuses: e.target.checked })}
                />
                <Checkbox
                  id="copy-tasks"
                  label={t('templates.create.copyTasks', 'Copy project tasks')}
                  checked={copyOptions.copyTasks}
                  onChange={(e) => {
                    setCopyOptions({
                      ...copyOptions,
                      copyTasks: e.target.checked,
                      // Disable dependent options if tasks are disabled
                      copyChecklists: e.target.checked ? copyOptions.copyChecklists : false,
                      copyServices: e.target.checked ? copyOptions.copyServices : false,
                      copyAssignments: e.target.checked ? copyOptions.copyAssignments : false
                    });
                  }}
                />
                <Checkbox
                  id="copy-checklists"
                  label={t('templates.create.copyChecklists', 'Copy task checklists')}
                  checked={copyOptions.copyChecklists}
                  disabled={!copyOptions.copyTasks}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyChecklists: e.target.checked })}
                />
                <Checkbox
                  id="copy-services"
                  label={t('templates.create.copyServices', 'Copy task services')}
                  checked={copyOptions.copyServices}
                  disabled={!copyOptions.copyTasks}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyServices: e.target.checked })}
                />
                <Checkbox
                  id="copy-assignments"
                  label={t('templates.create.copyAssignments', 'Copy task assignments')}
                  checked={copyOptions.copyAssignments}
                  disabled={!copyOptions.copyTasks}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyAssignments: e.target.checked })}
                />
              </div>
            </div>

          </div>
        </form>
        {/* Rendered inside the Dialog so it uses the nested-dialog overlay; its
            own Escape/X/overlay dismissal maps to "keep editing" and can never
            cascade into closing the underlying form. */}
        <ConfirmationDialog
          id="create-template-discard-confirmation"
          isOpen={guard.isConfirmingClose}
          onClose={guard.keepEditing}
          onConfirm={guard.confirmDiscard}
          title={t('templates.discardConfirmation.title', 'Discard unsaved template?')}
          message={t(
            'templates.discardConfirmation.message',
            'Your template has unsaved changes. If you leave now, those changes will be lost.'
          )}
          cancelLabel={t('templates.discardConfirmation.keepEditing', 'Keep editing')}
          confirmLabel={t('templates.discardConfirmation.discard', 'Discard template')}
        />
      </DialogContent>
    </Dialog>
  );
};

export default CreateTemplateDialog;
