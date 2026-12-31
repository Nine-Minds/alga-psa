'use client';

import React, { useState } from 'react';
import { Info } from 'lucide-react';
import { useTranslation } from '../lib/i18n/client';
import { Tooltip } from './Tooltip';

/** The one look of a field's label. `Label`, `Input`, the selects and `FormField` all use it. */
export const FIELD_LABEL_CLASS = 'block text-sm font-medium text-[rgb(var(--color-text-700))]';

/** The star before the label of a required field. */
export function RequiredMark(): React.ReactElement {
  const { t } = useTranslation('common');
  return (
    <span className="mr-1 text-primary" aria-hidden="true" title={t('label.required', { defaultValue: 'Required' })} data-required-mark>
      *
    </span>
  );
}

/** What is wrong with a field and what to do about it, under the field. */
export function FieldError({ id, messages }: { id?: string; messages: string[] }): React.ReactElement | null {
  if (messages.length === 0) return null;
  return (
    <div id={id} className="mt-help" data-field-error>
      {messages.map((message, index) => (
        <p key={index} className="text-sm text-destructive">
          {message}
        </p>
      ))}
    </div>
  );
}

/** The info icon after a label. The text is also in the page, hidden, for the control's description. */
export function FieldHelp({ id, label, children }: { id: string; label: string; children: React.ReactNode }): React.ReactElement {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  return (
    <>
      <Tooltip content={children} open={open} onOpenChange={setOpen} className="max-w-xs">
        <button
          type="button"
          data-field-help
          aria-label={t('form.helpFor', { label, defaultValue: 'Help for {{label}}' })}
          className="inline-flex shrink-0 rounded text-muted-foreground hover:text-[rgb(var(--color-text-700))] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
          onClick={(event) => {
            // The tooltip closes on a click. On a touch screen a tap is the only way to open it.
            event.preventDefault();
            setOpen(true);
          }}
        >
          <Info className="h-4 w-4" aria-hidden="true" />
        </button>
      </Tooltip>
      <span id={id} hidden>
        {children}
      </span>
    </>
  );
}
