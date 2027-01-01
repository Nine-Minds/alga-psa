'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';
import { IProject } from '@alga-psa/types';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { createTemplateFromProject } from '../../actions/projectTemplateActions';
import { useTranslation } from 'react-i18next';

interface CreateTemplateFormProps {
  projects: IProject[];
  categories: string[];
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export default function CreateTemplateForm({ projects, categories }: CreateTemplateFormProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  const [formData, setFormData] = useState({
    project_id: '',
    template_name: '',
    description: '',
    category: ''
  });

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    if (!formData.project_id || !formData.template_name) {
      toast.error(t('templates.create.projectRequired', 'Project and template name are required'));
      return;
    }

    try {
      setLoading(true);

      const templateId = await createTemplateFromProject(formData.project_id, {
        template_name: formData.template_name,
        description: formData.description || undefined,
        category: formData.category || undefined
      });
      if (isReturnedActionError(templateId)) {
        handleError(getErrorMessage(templateId));
        return;
      }

      toast.success(t('templates.create.createdSuccess', 'Template created successfully'));
      router.push(`/msp/projects/templates/${templateId}`);
    } catch (error) {
      handleError(error, t('templates.create.createFailed', 'Failed to create template'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <ListPage>
      <ListPageHeading title={t('templates.create.title', 'Create template from project')} />
      <div className="space-y-block">
        <form onSubmit={handleSubmit} className="space-y-field">
          <div>
            <label className="block text-sm font-medium mb-label">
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
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-label">
              {t('templates.create.templateNameLabel', 'Template name *')}
            </label>
            <Input
              id="template-name"
              value={formData.template_name}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, template_name: e.target.value })}
              placeholder={t('templates.create.templateNamePlaceholder', 'Enter template name')}
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-label">
              {t('templates.create.descriptionLabel', 'Description')}
            </label>
            <TextArea
              id="template-description"
              value={formData.description}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setFormData({ ...formData, description: e.target.value })}
              placeholder={t('templates.create.descriptionPlaceholder', 'Enter template description')}
              rows={4}
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-label">
              {t('templates.create.categoryLabel', 'Category')}
            </label>
            <Input
              id="template-category"
              value={formData.category}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setFormData({ ...formData, category: e.target.value })}
              placeholder={t('templates.create.categoryPlaceholder', 'e.g., Software development, Network setup')}
              list="category-suggestions"
            />
            <datalist id="category-suggestions">
              {categories.map(cat => (
                <option key={cat} value={cat} />
              ))}
            </datalist>
          </div>

          <div className="flex gap-toolbar">
            <Button
              id="create-template-submit"
              type="submit"
              disabled={loading}
            >
              {loading
                ? t('templates.create.creating', 'Creating...')
                : t('templates.create.create', 'Create template')}
            </Button>
            <Button
              id="cancel-create-template"
              type="button"
              variant="outline"
              onClick={() => router.back()}
            >
              {t('common:actions.cancel', 'Cancel')}
            </Button>
          </div>
        </form>
      </div>
    </ListPage>
  );
}
