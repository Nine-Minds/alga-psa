'use client';

import React, { useContext, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '../lib/i18n/client';
import { Alert, AlertDescription, AlertTitle } from './Alert';
import { DialogPinnedSlotContext, type FormFieldEntry } from './FormContext';

interface FormErrorSummaryProps {
  fields: Array<[string, FormFieldEntry]>;
  /** Counts the failed saves: each one brings the focus to the box. */
  attempt: number;
  /** What went wrong with the save as a whole and belongs to no field. */
  error?: React.ReactNode;
}

/**
 * The box after a failed save. `Form` draws it, a screen never does. It stays in view while the form
 * scrolls: under the dialog's title in a dialog, at the top of the scroll area on a page.
 */
export function FormErrorSummary({ fields, attempt, error }: FormErrorSummaryProps): React.ReactElement | null {
  const { t } = useTranslation('common');
  const slot = useContext(DialogPinnedSlotContext);
  const boxRef = useRef<HTMLDivElement>(null);
  const hasFields = fields.length > 0;

  useEffect(() => {
    if (hasFields) boxRef.current?.querySelector<HTMLElement>('[data-field-link]')?.focus({ preventScroll: Boolean(slot) });
  }, [hasFields, attempt, slot]);

  if (!hasFields && !error) return null;

  const box = (
    <div
      ref={boxRef}
      data-form-error-summary
      className={slot
        ? 'space-y-field px-dialog-x pt-dialog-y'
        : 'sticky top-[var(--ui-form-pin-top,0px)] z-10 space-y-field'}
    >
      {error ? (
        <Alert variant="destructive" className="px-card-x py-card-y [&>svg]:top-3">
          <AlertDescription className="break-words">{error}</AlertDescription>
        </Alert>
      ) : null}
      {hasFields ? (
        <Alert variant="destructive" className="px-card-x py-card-y [&>svg]:top-3">
          <AlertTitle className="leading-5">
            {t('form.attention', {
              count: fields.length,
              defaultValue_one: '{{count}} field needs attention',
              defaultValue: '{{count}} fields need attention',
            })}
          </AlertTitle>
          <AlertDescription>
            <ul className="flex flex-wrap gap-x-3 gap-y-1">
              {fields.map(([id, field]) => (
                <li key={id} className="min-w-0">
                  <button
                    type="button"
                    data-field-link
                    className="break-words rounded text-left font-medium underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
                    onClick={field.focus}
                  >
                    {field.label}
                  </button>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );

  return slot ? createPortal(box, slot) : box;
}
