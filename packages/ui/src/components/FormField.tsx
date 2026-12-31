'use client';

import React, { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../lib/utils';
import { useFocusWithin } from '../lib/useFocusWithin';
import { FIELD_LABEL_CLASS, FieldError, FieldHelp, RequiredMark } from './FieldParts';
import { FieldWarnings } from './FieldWarnings';
import { FormContext } from './FormContext';
import { FormFieldContext, type FormFieldClaim, type FormFieldContextValue } from './FormFieldContext';

export interface FormFieldProps {
  label: string;
  /** Draws the star. The check itself is the form's: pass what is missing as `error`. */
  required?: boolean;
  /** Stands behind an info icon after the label. */
  help?: React.ReactNode;
  /**
   * What is wrong with the value the field holds now, and what to do about it. Pass it as soon as it
   * is true: inside a `Form` the field shows it when the person leaves the field or presses Save.
   */
  error?: string | string[] | null;
  /** Doubts that never stop a save. */
  warnings?: string[];
  /** `inline` for a switch or a checkbox: the control comes first, its label at its right. */
  layout?: 'stacked' | 'inline';
  children: React.ReactNode;
  /** Placement in a grid only; the distance to other fields belongs to the form. */
  className?: string;
}

const FOCUSABLE = 'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), button:not([disabled]):not([data-field-help]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

/**
 * The one frame of a field: label, required star, help and error around any shared control. The
 * control finds its label, description and state by itself, so a screen passes no id for them.
 * Rules: docs/ui/design_guidelines.md, "Dialogs and forms".
 */
export function FormField({
  label,
  required = false,
  help,
  error,
  warnings = [],
  layout = 'stacked',
  children,
  className,
}: FormFieldProps): React.ReactElement {
  const id = useId();
  const labelId = `${id}label`;
  const helpId = `${id}help`;
  const errorId = `${id}error`;
  const warningsId = `${id}warnings`;
  const form = useContext(FormContext);
  const boxRef = useRef<HTMLDivElement>(null);
  const controlRef = useRef<HTMLDivElement>(null);
  const [claims, setClaims] = useState<FormFieldClaim[]>([]);
  const [isMounted, setIsMounted] = useState(false);
  const [isTouched, setIsTouched] = useState(false);
  const { focusProps } = useFocusWithin(() => setIsTouched(true));

  const messages = (Array.isArray(error) ? error : [error]).filter((message): message is string => Boolean(message));
  const hasError = messages.length > 0;
  const showsError = hasError && (!form || isTouched || form.attempted);

  // A group of controls in one field, or a control that does not know the frame, is named as a group.
  const control = claims.length === 1 ? claims[0] : undefined;
  const isGroup = isMounted && !control;

  const claim = useCallback((next: FormFieldClaim) => {
    setClaims((current) => [...current, next]);
    return () => setClaims((current) => current.filter((candidate) => candidate !== next));
  }, []);

  useEffect(() => setIsMounted(true), []);

  const focusControl = useCallback(() => {
    boxRef.current?.scrollIntoView?.({ block: 'center' });
    if (control?.focus) {
      control.focus();
      return;
    }
    const element = (control && document.getElementById(control.id))
      ?? controlRef.current?.querySelector<HTMLElement>(FOCUSABLE);
    element?.focus();
  }, [control]);
  const focusRef = useRef(focusControl);
  focusRef.current = focusControl;

  const register = form?.register;
  useLayoutEffect(
    () => register?.(id, { label, hasError, element: boxRef, focus: () => focusRef.current() }),
    [register, id, label, hasError],
  );

  const settledAt = form?.settledAt;
  const seenSettledAt = useRef(settledAt);
  useEffect(() => {
    // Every field was put right after a failed save: from here on each one speaks for itself.
    if (settledAt !== seenSettledAt.current) setIsTouched(true);
    seenSettledAt.current = settledAt;
  }, [settledAt]);

  const hasWarnings = warnings.length > 0;
  const describedBy = [help && helpId, showsError && errorId, hasWarnings && warningsId].filter(Boolean).join(' ') || undefined;
  const context = useMemo<FormFieldContextValue>(
    () => ({ labelId, labelText: label, describedBy, required, invalid: showsError, claim }),
    [labelId, label, describedBy, required, showsError, claim],
  );

  const labelRow = (
    <div className="flex min-w-0 items-center gap-1.5">
      <label
        id={labelId}
        htmlFor={control && !control.focus ? control.id : undefined}
        onClick={control?.focus}
        className={cn(FIELD_LABEL_CLASS, 'min-w-0 break-words')}
      >
        {required && <RequiredMark />}
        {label}
      </label>
      {help ? <FieldHelp id={helpId} label={label}>{help}</FieldHelp> : null}
    </div>
  );
  const controlBox = (
    <div
      ref={controlRef}
      role={isGroup ? 'group' : undefined}
      aria-labelledby={isGroup ? labelId : undefined}
      aria-describedby={isGroup ? describedBy : undefined}
      // The red border of every control comes from here, whatever border the control has.
      className={cn('min-w-0 [&_[aria-invalid=true]]:border-destructive', layout === 'inline' && 'flex shrink-0')}
    >
      <FormFieldContext.Provider value={context}>{children}</FormFieldContext.Provider>
    </div>
  );

  return (
    <div ref={boxRef} className={cn('min-w-0', className)} data-form-field {...focusProps}>
      {layout === 'inline' ? (
        <div className="flex items-center gap-toolbar">
          {controlBox}
          {labelRow}
        </div>
      ) : (
        <>
          <div className="mb-label">{labelRow}</div>
          {controlBox}
        </>
      )}
      {showsError ? <FieldError id={errorId} messages={messages} /> : null}
      {hasWarnings ? <div id={warningsId}><FieldWarnings warnings={warnings} /></div> : null}
    </div>
  );
}

export default FormField;
