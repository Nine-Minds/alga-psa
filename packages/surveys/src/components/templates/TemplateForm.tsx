'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import Link from 'next/link';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Input } from '@alga-psa/ui/components/Input';
import { Button } from '@alga-psa/ui/components/Button';
import { Switch } from '@alga-psa/ui/components/Switch';
import { DeleteEntityDialog, useToast } from '@alga-psa/ui';
import {
  createSurveyTemplate,
  deleteSurveyTemplate,
  updateSurveyTemplate,
} from '@alga-psa/surveys/actions/surveyActions';
import { canDesignSurveyFormAction } from '@alga-psa/surveys/actions/surveyFormActions';
import type { SurveyTemplate } from '@alga-psa/surveys/actions/surveyActions';
import type { DeletionValidationResult } from '@alga-psa/types';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const isSurveyActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

interface TemplateFormProps {
  template?: SurveyTemplate;
  onSuccess: (template: SurveyTemplate) => void;
  onDeleteSuccess?: (templateId: string) => void;
  onCancel: () => void;
}

/**
 * What the template itself owns. The question, its marks, the comment box and
 * the thank-you message are the *form's* now — they are arranged in the
 * designer, which the "Design form" link opens — so they are no longer edited
 * twice in two places.
 */
interface FormState {
  templateName: string;
  isDefault: boolean;
  enabled: boolean;
}

export function TemplateForm({ template, onSuccess, onDeleteSuccess, onCancel }: TemplateFormProps) {
  const { t } = useTranslation('msp/surveys');
  const { t: tCommon } = useTranslation('common');
  const { toast } = useToast();
  const formInstanceId = useId();

  const initialState: FormState = useMemo(
    () => ({
      templateName: template?.templateName ?? '',
      isDefault: template?.isDefault ?? false,
      enabled: template?.enabled ?? true,
    }),
    [template]
  );

  const [formState, setFormState] = useState<FormState>(initialState);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  /** null until the answer arrives. */
  const [canDesignForm, setCanDesignForm] = useState<boolean | null>(null);

  // The designer asks for `settings`, which the rest of this screen does not,
  // so the only honest way to offer its button is to ask whether it would work.
  useEffect(() => {
    if (!template) {
      return;
    }
    let active = true;
    void (async () => {
      try {
        const allowed = await canDesignSurveyFormAction();
        // A probe that could not answer must not hide a button the user may
        // well have, so only a plain `false` withholds it.
        if (active) setCanDesignForm(typeof allowed === 'boolean' ? allowed : true);
      } catch {
        if (active) setCanDesignForm(true);
      }
    })();
    return () => {
      active = false;
    };
  }, [template]);

  const handleChange = <K extends keyof FormState>(key: K, value: FormState[K]): void => {
    setFormState((prev) => ({ ...prev, [key]: value }));
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsSubmitting(true);

    try {
      // No rating or prompt values here: a new template starts from the
      // default form, and an existing one keeps the form it has.
      const payload = {
        templateName: formState.templateName.trim(),
        isDefault: formState.isDefault,
        enabled: formState.enabled,
      };

      let result: SurveyTemplate;
      if (template) {
        const updated = await updateSurveyTemplate(template.templateId, payload);
        if (isSurveyActionError(updated)) {
          throw new Error(getErrorMessage(updated));
        }
        result = updated;
        toast({
          title: t('settings.templateList.toasts.updated', { defaultValue: 'Template updated' }),
          description: payload.templateName,
        });
      } else {
        const created = await createSurveyTemplate(payload);
        if (isSurveyActionError(created)) {
          throw new Error(getErrorMessage(created));
        }
        result = created;
        toast({
          title: t('settings.templateList.toasts.created', { defaultValue: 'Template created' }),
          description: payload.templateName,
        });
      }

      onSuccess(result);
    } catch (error) {
      console.error('[TemplateForm] Failed to save survey template', error);
      toast({
        title: t('settings.templateList.toasts.error', { defaultValue: 'Unable to save template' }),
        description: error instanceof Error ? error.message : '',
        variant: 'destructive',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  useEffect(() => {
    if (!isDeleteDialogOpen || !template) {
      return;
    }

    const runValidation = async () => {
      setIsDeleteValidating(true);
      try {
        const result = await preCheckDeletion('survey_template', template.templateId);
        setDeleteValidation(result);
      } catch (error) {
        console.error('[TemplateForm] Failed to validate survey template deletion', error);
        setDeleteValidation({
          canDelete: false,
          code: 'VALIDATION_FAILED',
          message: t('settings.templateForm.delete.validationFailed', {
            defaultValue: 'Failed to validate deletion. Please try again.',
          }),
          dependencies: [],
          alternatives: [],
        });
      } finally {
        setIsDeleteValidating(false);
      }
    };

    void runValidation();
  }, [isDeleteDialogOpen, t, template]);

  const resetDeleteState = () => {
    setIsDeleteDialogOpen(false);
    setDeleteValidation(null);
    setIsDeleteValidating(false);
  };

  const handleDelete = () => {
    if (!template) {
      return;
    }
    setDeleteValidation(null);
    setIsDeleteDialogOpen(true);
  };

  const handleDeleteConfirm = async () => {
    if (!template) {
      return;
    }

    setIsDeleting(true);
    try {
      const result = await deleteSurveyTemplate(template.templateId);
      if (result.success) {
        toast({
          title: t('settings.templateList.toasts.deleted', { defaultValue: 'Template deleted' }),
          description: template.templateName,
        });
        onDeleteSuccess?.(template.templateId);
        resetDeleteState();
        return;
      }

      setDeleteValidation(result);
    } catch (error) {
      console.error('[TemplateForm] Failed to delete survey template', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message:
          error instanceof Error
            ? error.message
            : t('settings.templateForm.delete.error', {
                defaultValue: 'Unable to delete template',
              }),
        dependencies: [],
        alternatives: [],
      });
    } finally {
      setIsDeleting(false);
    }
  };

  const submitLabel = template
    ? t('settings.templateForm.actions.save', { defaultValue: 'Save changes' })
    : t('settings.templateForm.actions.create', { defaultValue: 'Create template' });

  return (
    <>
    <form onSubmit={handleSubmit} className="space-y-6">
      <div className="space-y-2">
        <label
          className="text-sm font-medium text-[rgb(var(--color-text-700))]"
          htmlFor={`${formInstanceId}-name`}
        >
          {t('settings.templateForm.labels.name', { defaultValue: 'Template name' })}
        </label>
        <Input
          id={`${formInstanceId}-name`}
          value={formState.templateName}
          onChange={(event) => handleChange('templateName', event.target.value)}
          required
        />
      </div>

      {/* The question, its marks, the comment box and the thank-you message are
          the form's own, arranged in the designer rather than here. */}
      <div className="flex flex-col gap-2 rounded-lg border border-[rgb(var(--color-border-200))] p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <p className="text-sm font-medium text-[rgb(var(--color-text-800))]">
            {t('settings.templateForm.form.title', { defaultValue: 'Response form' })}
          </p>
          <p className="text-xs text-[rgb(var(--color-text-600))]">
            {t('settings.templateForm.form.description', {
              defaultValue:
                'The rating question, any follow-up questions and the page’s colours live in the form designer.',
            })}
          </p>
        </div>
        {!template ? (
          <p className="text-xs text-[rgb(var(--color-text-600))]">
            {t('settings.templateForm.form.afterCreate', {
              defaultValue: 'Save the template first, then design its form.',
            })}
          </p>
        ) : canDesignForm === false ? (
          // The designer asks for the `settings` permission, so a user without
          // it is told why instead of being sent to a button that refuses.
          <p
            id={`${formInstanceId}-design-form-denied`}
            className="text-xs text-[rgb(var(--color-text-600))] sm:max-w-xs sm:text-right"
          >
            {t('settings.templateForm.form.designDenied', {
              defaultValue:
                'Only an administrator can change this form. Ask one to open the form designer.',
            })}
          </p>
        ) : canDesignForm === null ? (
          // The answer is still in flight; offering the link now would be the
          // same dead end for the user who turns out not to have it.
          <Button id={`${formInstanceId}-design-form`} type="button" variant="outline" disabled>
            {t('settings.templateForm.form.design', { defaultValue: 'Design form' })}
          </Button>
        ) : (
          <Button id={`${formInstanceId}-design-form`} type="button" variant="outline" asChild>
            <Link href={`/msp/surveys/settings/${template.templateId}/form`}>
              {t('settings.templateForm.form.design', { defaultValue: 'Design form' })}
            </Link>
          </Button>
        )}
      </div>

      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div className="flex flex-col gap-3">
          <Switch
            id={`${formInstanceId}-default`}
            checked={formState.isDefault}
            onCheckedChange={(checked) => handleChange('isDefault', Boolean(checked))}
            label={t('settings.templateForm.labels.isDefault', {
              defaultValue: 'Set as default template',
            })}
          />
          <Switch
            id={`${formInstanceId}-enabled`}
            checked={formState.enabled}
            onCheckedChange={(checked) => handleChange('enabled', Boolean(checked))}
            label={t('settings.templateForm.labels.enabled', {
              defaultValue: 'Template enabled',
            })}
          />
        </div>

        <div className="flex flex-col gap-2 md:flex-row md:items-center">
          {template && (
            <Button
              id={`${formInstanceId}-delete`}
              type="button"
              variant="accent"
              onClick={handleDelete}
              disabled={isDeleting || isSubmitting}
            >
              {t('settings.templateForm.actions.delete', { defaultValue: 'Delete template' })}
            </Button>
          )}
          <div className="flex items-center gap-2">
            <Button
              id={`${formInstanceId}-cancel`}
              type="button"
              variant="outline"
              onClick={onCancel}
              disabled={isSubmitting}
            >
              {tCommon('actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button id={`${formInstanceId}-submit`} type="submit" disabled={isSubmitting}>
              {isSubmitting ? `${submitLabel}...` : submitLabel}
            </Button>
          </div>
        </div>
      </div>
    </form>

    <DeleteEntityDialog
      id={template ? `delete-survey-template-${template.templateId}` : 'delete-survey-template-dialog'}
      isOpen={isDeleteDialogOpen}
      onClose={resetDeleteState}
      onConfirmDelete={handleDeleteConfirm}
      entityName={
        template?.templateName ||
        t('settings.templateForm.delete.entityFallback', {
          defaultValue: 'this survey template',
        })
      }
      validationResult={deleteValidation}
      isValidating={isDeleteValidating}
      isDeleting={isDeleting}
    />
    </>
  );
}

export default TemplateForm;
