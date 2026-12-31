'use client';

import React, { useMemo } from 'react';
import CustomSelect, { type SelectOption } from './CustomSelect';
import { useInForm } from './FormContext';
import { FormField } from './FormField';

const NO_GROUP_VALUE = 'none';

export interface ContactGroupSelectOption {
  group_id: string;
  /** The text of the option, usually the name with its member count. */
  label: string;
  /** Members a ticket email reaches. */
  mailable_count: number;
}

export interface ContactGroupSelectProps {
  id: string;
  label?: string;
  options: ContactGroupSelectOption[];
  value: string | null | undefined;
  /** Shown for a value that is not among the options. */
  unknownLabel: string;
  noneLabel: string;
  nobodyNotifiedText: string;
  onChange: (groupId: string | null) => void;
  /** Rendered instead of the picker when there is nothing to pick and nothing picked. */
  emptyState?: React.ReactNode;
  disabled?: boolean;
  className?: string;
  /** Extra notes under the picker. */
  children?: React.ReactNode;
}

/** A client's contact groups as one optional choice. Presentational: callers load and translate. */
export function ContactGroupSelect({
  id,
  label,
  options,
  value,
  unknownLabel,
  noneLabel,
  nobodyNotifiedText,
  onChange,
  emptyState = null,
  disabled,
  className,
  children,
}: ContactGroupSelectProps): React.JSX.Element | null {
  const inForm = useInForm();
  const selected = value ? options.find((option) => option.group_id === value) : undefined;

  const selectOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [
      { value: NO_GROUP_VALUE, label: noneLabel },
      ...options.map((option) => ({ value: option.group_id, label: option.label })),
    ];
    if (value && !selected) list.push({ value, label: unknownLabel });
    return list;
  }, [options, selected, value, noneLabel, unknownLabel]);

  if (options.length === 0 && !value) return emptyState ? <>{emptyState}</> : null;

  const control = (
    <>
      <CustomSelect
        id={id}
        label={label}
        options={selectOptions}
        value={value ?? NO_GROUP_VALUE}
        onValueChange={(next) => onChange(next === NO_GROUP_VALUE ? null : next)}
        disabled={disabled}
        className="w-full"
      />
      {selected && selected.mailable_count === 0 ? (
        <p id={`${id}-nobody-notified`} className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
          {nobodyNotifiedText}
        </p>
      ) : null}
      {children}
    </>
  );

  return inForm && label ? (
    <FormField label={label} className={className}>{control}</FormField>
  ) : (
    <div className={className}>{control}</div>
  );
}

export default ContactGroupSelect;
