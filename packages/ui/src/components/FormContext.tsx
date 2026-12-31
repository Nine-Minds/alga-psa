'use client';

import React from 'react';
import { FormFieldContext } from './FormFieldContext';

export interface FormFieldEntry {
  label: string;
  hasError: boolean;
  element: React.RefObject<HTMLElement | null>;
  focus: () => void;
}

export interface FormContextValue {
  /** The last save failed on its fields and not every one was put right since. Every error shows. */
  attempted: boolean;
  /** Counts the times the last field in error was put right after a failed save. */
  settledAt: number;
  /** Only a field that is on the form is registered, so the box can name no other. */
  register: (id: string, field: FormFieldEntry) => () => void;
}

export const FormContext = React.createContext<FormContextValue | null>(null);

/** A shared part that keeps its own frame elsewhere draws a `FormField` inside a `Form`. */
export const useInForm = (): boolean => React.useContext(FormContext) !== null;

/** Where a dialog pins what must stay in view while its body scrolls. Null outside a dialog. */
export const DialogPinnedSlotContext = React.createContext<HTMLElement | null>(null);

/**
 * Around the content of a dialog or a drawer. What opens over a form is not a part of that form,
 * though React's context reaches into it.
 */
export function OverlayFormScope({ pinnedSlot = null, children }: { pinnedSlot?: HTMLElement | null; children: React.ReactNode }): React.ReactElement {
  return (
    <DialogPinnedSlotContext.Provider value={pinnedSlot}>
      <FormContext.Provider value={null}>
        <FormFieldContext.Provider value={null}>{children}</FormFieldContext.Provider>
      </FormContext.Provider>
    </DialogPinnedSlotContext.Provider>
  );
}
