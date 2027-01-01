'use client';

/**
 * What an empty form opens with. The templates are ordinary form schemas shipped as data, so
 * picking one simply fills the canvas; nothing it adds is locked.
 */
import React from 'react';
import { FilePlus2, FileText, KeyRound, UserPlus, Wrench, type LucideIcon } from 'lucide-react';

const TEMPLATE_ICON_MAP: Record<string, LucideIcon> = {
  FilePlus2,
  FileText,
  KeyRound,
  UserPlus,
  Wrench,
};
import { useFormBuilderTranslation } from './i18n';
import type { FormBuilderTemplate } from './formBuilderTemplates';

export interface FormBuilderTemplateGalleryProps {
  templates: FormBuilderTemplate[];
  onChoose: (template: FormBuilderTemplate) => void;
}

export function FormBuilderTemplateGallery({
  templates,
  onChoose,
}: FormBuilderTemplateGalleryProps): React.ReactElement {
  const { t } = useFormBuilderTranslation();

  return (
    <div id="service-request-form-template-gallery" className="mx-auto w-full max-w-2xl space-y-block p-card">
      <div className="space-y-title text-center">
        <h2 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
          {t('formBuilder.gallery.title')}
        </h2>
        <p className="text-sm text-[rgb(var(--color-text-600))]">{t('formBuilder.gallery.subtitle')}</p>
      </div>
      <ul className="grid grid-cols-1 gap-block sm:grid-cols-2">
        {templates.map((template) => {
          const Icon = TEMPLATE_ICON_MAP[template.icon] ?? FileText;
          return (
            <li key={template.id}>
              <button
                id={`service-request-form-template-${template.id}`}
                type="button"
                onClick={() => onChoose(template)}
                className="flex h-full w-full flex-col items-start gap-fact rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile text-left transition-colors hover:border-[rgb(var(--color-primary-300))] hover:bg-[rgb(var(--color-border-100))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-primary-400))]"
              >
                <Icon className="h-5 w-5 text-[rgb(var(--color-primary-500))]" />
                <span className="text-sm font-medium text-[rgb(var(--color-text-900))]">
                  {template.name}
                </span>
                <span className="text-xs text-[rgb(var(--color-text-600))]">
                  {template.description}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
