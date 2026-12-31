'use client';

import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { FormContext, type FormContextValue, type FormFieldEntry } from './FormContext';
import { FormErrorSummary } from './FormErrorSummary';

export interface FormHandle {
  /**
   * For a button that saves in another way than the form's own submit ("Save as draft"). True when
   * every field is right. If not, it shows what a failed save shows. Also for errors of fields that
   * the server found: call it once they are on the form.
   */
  check: () => boolean;
}

export interface FormProps {
  id?: string;
  /** Runs only when no field on the form has an error. */
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  /** Why the save failed, when it belongs to no field: no permission, a lost connection. */
  error?: React.ReactNode;
  /** The form stands inside another form's markup, where HTML allows no second `<form>`. */
  nested?: boolean;
  children: React.ReactNode;
  ref?: React.Ref<FormHandle>;
}

const FORM_CLASS = 'space-y-field';

/**
 * A stack of `FormField`s and `FormSection`s with one distance. It decides when an error shows, stops
 * a save while a field has one, and then names the fields in a box that stays in view.
 * Rules: docs/ui/design_guidelines.md, "Dialogs and forms".
 */
export function Form({ id, onSubmit, error, nested = false, children, ref }: FormProps): React.ReactElement {
  const [fields, setFields] = useState<ReadonlyMap<string, FormFieldEntry>>(() => new Map());
  const fieldsRef = useRef(new Map<string, FormFieldEntry>());
  const [attempt, setAttempt] = useState(0);
  const [attempted, setAttempted] = useState(false);
  const [settledAt, setSettledAt] = useState(0);

  const register = useCallback<FormContextValue['register']>((fieldId, field) => {
    fieldsRef.current.set(fieldId, field);
    setFields(new Map(fieldsRef.current));
    return () => {
      if (fieldsRef.current.get(fieldId) !== field) return;
      fieldsRef.current.delete(fieldId);
      setFields(new Map(fieldsRef.current));
    };
  }, []);

  const check = useCallback(() => {
    const isRight = !Array.from(fieldsRef.current.values()).some((field) => field.hasError);
    // A save that went through the check is over for the fields, also when the server refuses it:
    // what becomes wrong later was not part of it and must not open the box or take the focus.
    setAttempted(!isRight);
    if (!isRight) setAttempt((current) => current + 1);
    return isRight;
  }, []);
  useImperativeHandle(ref, () => ({ check }), [check]);

  const failing = useMemo(
    () => Array.from(fields).filter(([, field]) => field.hasError),
    [fields],
  );
  const hadFailing = useRef(false);
  useEffect(() => {
    const isFailing = attempted && failing.length > 0;
    if (hadFailing.current && attempted && !isFailing) {
      setAttempted(false);
      setSettledAt((current) => current + 1);
    }
    hadFailing.current = isFailing;
  }, [attempted, failing.length]);

  const context = useMemo(() => ({ attempted, settledAt, register }), [attempted, settledAt, register]);

  // In the order of the page, also when a field came later than the ones under it.
  const named = attempted
    ? [...failing].sort(([, a], [, b]) => {
        if (!a.element.current || !b.element.current) return 0;
        return a.element.current.compareDocumentPosition(b.element.current) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
      })
    : [];

  const content = (
    <FormContext.Provider value={context}>
      <FormErrorSummary fields={named} attempt={attempt} error={error} />
      {children}
    </FormContext.Provider>
  );

  if (nested) return <div id={id} className={FORM_CLASS}>{content}</div>;

  return (
    <form
      id={id}
      className={FORM_CLASS}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        // A dialog's form sends its events on to the form that opened it.
        event.stopPropagation();
        if (check()) onSubmit(event);
      }}
    >
      {content}
    </form>
  );
}

export default Form;
