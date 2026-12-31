'use client';

import * as React from 'react';
import { Button } from './Button';
import { AutomationProps } from '../ui-reflection/types';
import { useTranslation } from '../lib/i18n/client';
import { cn } from '../lib/utils';

export interface FormActionsProps extends AutomationProps {
  /** "Save" for a new entry, "Save changes" for an existing one. */
  mode: 'create' | 'edit';
  /** Gives the buttons the ids `${id}-cancel` and `${id}-save`. */
  id: string;
  /** Keep an id that tests or automation already use. */
  cancelId?: string;
  saveId?: string;
  /** Custom primary action label when the form does not save a record. */
  saveLabel?: string;
  /** While true the primary button reads "Saving…" and both buttons are disabled. */
  isSaving?: boolean;
  /** Any other reason the entry cannot be saved yet. */
  saveDisabled?: boolean;
  /** Without it the row holds only the primary button. */
  onCancel?: React.MouseEventHandler<HTMLButtonElement>;
  /** Without it the primary button submits the surrounding form, or the one named by `form`. */
  onSave?: React.MouseEventHandler<HTMLButtonElement>;
  /** Id of a form elsewhere on the page, for a button outside it. */
  form?: string;
  size?: 'default' | 'sm';
  /** Other ways to finish the form, at the far left: "Save as draft", "Save and open", "Delete". */
  extra?: React.ReactNode;
  /** The old place of extra buttons, right before Cancel. New screens use `extra`. */
  children?: React.ReactNode;
  /** Spacing and placement only; the look belongs to the control. */
  className?: string;
}

/** The one Save / Cancel row of a form: Cancel on the left, the primary button last. */
export function FormActions({
  mode,
  id,
  cancelId = `${id}-cancel`,
  saveId = `${id}-save`,
  saveLabel,
  isSaving = false,
  saveDisabled = false,
  onCancel,
  onSave,
  form,
  size = 'default',
  extra,
  children,
  className,
}: FormActionsProps) {
  const { t } = useTranslation('common');

  return (
    <div className={cn('flex flex-wrap justify-end gap-toolbar', className)} data-form-actions>
      {extra ? <div className="mr-auto flex flex-wrap gap-toolbar">{extra}</div> : null}
      {children}
      {onCancel ? (
        <Button id={cancelId} variant="outline" size={size} disabled={isSaving} onClick={onCancel}>
          {t('actions.cancel', 'Cancel')}
        </Button>
      ) : null}
      <Button
        id={saveId}
        type={onSave ? 'button' : 'submit'}
        form={form}
        size={size}
        disabled={isSaving || saveDisabled}
        onClick={onSave}
      >
        {isSaving
          ? t('actions.saving', 'Saving…')
          : saveLabel ?? (mode === 'edit'
            ? t('actions.saveChanges', 'Save changes')
            : t('actions.save', 'Save'))}
      </Button>
    </div>
  );
}

export default FormActions;
