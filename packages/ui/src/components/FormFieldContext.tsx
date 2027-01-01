'use client';

import React from 'react';

/** How the frame reaches the control it stands around. */
export interface FormFieldClaim {
  /** The DOM id the label points at. */
  id: string;
  /** For a control that a `<label>` cannot focus, such as an editor. */
  focus?: () => void;
}

export interface FormFieldContextValue {
  labelId: string;
  /** The label as plain text, for UI reflection. */
  labelText?: string;
  describedBy?: string;
  required: boolean;
  invalid: boolean;
  claim: (claim: FormFieldClaim) => () => void;
}

export const FormFieldContext = React.createContext<FormFieldContextValue | null>(null);

/**
 * For the parts of a control that hold controls of their own, such as the search field of a
 * dropdown: they are not the field.
 */
export function FormFieldBoundary({ children }: { children: React.ReactNode }): React.ReactElement {
  return <FormFieldContext.Provider value={null}>{children}</FormFieldContext.Provider>;
}

/**
 * Every shared control calls this. Inside a `FormField` it draws no label, star, error or margin of
 * its own and puts `aria` on the element with the given id. Outside one it stays as it is.
 */
export function useFormFieldControl(id: string, focus?: () => void) {
  const field = React.useContext(FormFieldContext);
  const claim = field?.claim;
  const focusRef = React.useRef(focus);
  focusRef.current = focus;
  const focusesItself = Boolean(focus);

  React.useLayoutEffect(
    () => claim?.({ id, focus: focusesItself ? () => focusRef.current?.() : undefined }),
    [claim, id, focusesItself],
  );

  return {
    inField: field !== null,
    labelId: field?.labelId,
    labelText: field?.labelText,
    required: field?.required ?? false,
    invalid: field?.invalid ?? false,
    aria: field
      ? {
          'aria-describedby': field.describedBy,
          'aria-invalid': field.invalid || undefined,
          'aria-required': field.required || undefined,
        }
      : {},
  };
}

/**
 * The same for a picker whose trigger is a plain button. Its text is the value it holds, so the name
 * is the label and that text; a `<label for>` would put the label in place of the text.
 */
export function useFormFieldButton(id: string) {
  const field = useFormFieldControl(id, () => document.getElementById(id)?.focus());
  const { 'aria-describedby': describedBy, 'aria-invalid': invalid } = field.aria;
  return {
    inField: field.inField,
    aria: field.inField
      ? { 'aria-labelledby': `${field.labelId} ${id}`, 'aria-describedby': describedBy, 'aria-invalid': invalid }
      : {},
  };
}
