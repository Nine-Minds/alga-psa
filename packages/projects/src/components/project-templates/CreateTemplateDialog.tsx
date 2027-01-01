'use client';

import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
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
    if (isSubmitting) return;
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
    <FormActions
      id="create-template-dialog"
      form="create-template-dialog-form"
      mode="create"
      cancelId="cancel-button"
      saveId="create-button"
      onCancel={guard.requestClose}
      isSaving={isSubmitting}
    />
  );

  return (
    <Dialog
      isOpen={true}
      onClose={guard.requestClose}
      title={t('templates.create.dialogTitle', 'New template from project')}
      footer={footer}
    >
      <DialogContent>
        <Form id="create-template-dialog-form" onSubmit={handleSubmit}>
          <div className="space-y-field">
            <FormField label={t('templates.create.sourceProjectLabel', 'Source project')} required error={String((formData.project_id) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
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
            </FormField>

            <FormField label={t('templates.create.templateNameLabel', 'Template name')} required error={String((formData.template_name) ?? '').trim() ? null : t('common:form.missing.enterName')}>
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
            </FormField>

            <FormField label={t('templates.create.descriptionLabel', 'Description')}>
              <TextArea
                id="template-description"
                value={formData.description}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                  setFormData({ ...formData, description: e.target.value })
                }
                placeholder={t('templates.create.descriptionPlaceholder', 'Enter template description')}
                rows={3}
              />
            </FormField>

            <div>
              <FormField label={t('templates.create.categoryLabel', 'Category')}>
                <Input
                id="template-category"
                value={formData.category}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setFormData({ ...formData, category: e.target.value })
                }
                placeholder={t('templates.create.categoryPlaceholder', 'e.g., Software development, Network setup')}
                list="category-suggestions"
              />
              </FormField>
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
                <FormField layout="inline" label={t('templates.create.copyPhases', 'Copy project phases')}>
                  <Checkbox
                  id="copy-phases"
                  checked={copyOptions.copyPhases}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyPhases: e.target.checked })}
                />
                </FormField>
                <FormField layout="inline" label={t('templates.create.copyStatuses', 'Copy project columns/statuses')}>
                  <Checkbox
                  id="copy-statuses"
                  checked={copyOptions.copyStatuses}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyStatuses: e.target.checked })}
                />
                </FormField>
                <FormField layout="inline" label={t('templates.create.copyTasks', 'Copy project tasks')}>
                  <Checkbox
                  id="copy-tasks"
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
                </FormField>
                <FormField layout="inline" label={t('templates.create.copyChecklists', 'Copy task checklists')}>
                  <Checkbox
                  id="copy-checklists"
                  checked={copyOptions.copyChecklists}
                  disabled={!copyOptions.copyTasks}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyChecklists: e.target.checked })}
                />
                </FormField>
                <FormField layout="inline" label={t('templates.create.copyServices', 'Copy task services')}>
                  <Checkbox
                  id="copy-services"
                  checked={copyOptions.copyServices}
                  disabled={!copyOptions.copyTasks}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyServices: e.target.checked })}
                />
                </FormField>
                <FormField layout="inline" label={t('templates.create.copyAssignments', 'Copy task assignments')}>
                  <Checkbox
                  id="copy-assignments"
                  checked={copyOptions.copyAssignments}
                  disabled={!copyOptions.copyTasks}
                  onChange={(e) => setCopyOptions({ ...copyOptions, copyAssignments: e.target.checked })}
                />
                </FormField>
              </div>
            </div>

          </div>
        </Form>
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
