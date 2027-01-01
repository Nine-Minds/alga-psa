'use client';

/**
 * The input control for a field type. One switch, in the registry's own package, so every
 * consumer of the registry renders a type the same way and a new type is added in one place.
 * Knows nothing about service requests, or about forms beyond "an answer is being edited".
 *
 * Controls that do not post themselves (the select, the date pickers, the checkbox list)
 * emit a hidden input when `name` is given, so a plain `<form>` POST carries the answer.
 */
import React from 'react';
import { Input } from '../components/Input';
import { NumericInput } from '../components/NumericInput';
import { numberToText, textToNumber } from '../lib/numberText';
import { TextArea } from '../components/TextArea';
import { Checkbox } from '../components/Checkbox';
import { RadioGroup } from '../components/RadioGroup';
import SearchableSelect from '../components/SearchableSelect';
import { DatePicker } from '../components/DatePicker';
import { DateTimePicker } from '../components/DateTimePicker';
import { ContactPicker } from '../components/ContactPicker';
import UserPicker from '../components/UserPicker';
import type { IContact, IUser } from '@alga-psa/types';
import { getFieldType } from './registry';
import type { FieldLookupEntity, FieldLookupOption } from './lookup';
import { DEFAULT_RATING_LABELS, getRatingMark } from './ratingMarks';
import type { FieldOption, FieldRatingConfig, FieldTypeKey } from './types';

export interface FieldInputControlProps {
  /** Element id, also the anchor an error message points at. */
  id: string;
  type: FieldTypeKey | string;
  value: unknown;
  onChange: (value: unknown) => void;
  options?: readonly FieldOption[];
  /**
   * A lookup's picker: which entity it picks and the choices the server resolved for this
   * requester. The control never fetches anything itself.
   */
  lookup?: { entity: FieldLookupEntity; options: readonly FieldLookupOption[] };
  placeholder?: string | null;
  required?: boolean;
  disabled?: boolean;
  /** Posted field name; omitted when the control is not inside a posting form. */
  name?: string;
  /** Visible label. The control renders it when the layout does not. */
  label?: React.ReactNode;
  invalid?: boolean;
  describedBy?: string;
  /** Multi-select / option lists need wording that the registry must not own. */
  labels?: {
    selectPlaceholder?: string;
    /** Only where an empty date means something, e.g. "No default answer". */
    datePlaceholder?: string;
  };
  /** A rating element's marks, scale and per-score wording. */
  rating?: FieldRatingConfig;
}

/** The scores a rating element offers, with the mark and the wording for each. */
export function ratingChoices(
  rating: FieldRatingConfig | undefined,
): Array<{ score: number; mark: string; label: string }> {
  const scale = Number(rating?.scale) > 0 ? Math.floor(Number(rating?.scale)) : 5;
  const type = rating?.type ?? 'emojis';
  const defaults = DEFAULT_RATING_LABELS[scale] ?? {};
  return Array.from({ length: scale }, (_entry, index) => {
    const score = index + 1;
    const key = String(score);
    return {
      score,
      mark: getRatingMark(score, type, scale),
      label: rating?.labels?.[key] ?? defaults[key] ?? key,
    };
  });
}

function toIsoDateString(value: Date | undefined): string {
  if (!value) return '';
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Date-only strings must round-trip as local dates; `new Date('YYYY-MM-DD')` parses as UTC
 * and can shift the day in a negative offset.
 */
export function parseFieldDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  const parsed = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    : new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));

const asList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

// The shared pickers take full entity rows; these carry only what the pickers read for display.
function toPickerContact(option: FieldLookupOption): IContact {
  return {
    contact_name_id: option.id,
    full_name: option.label,
    email: option.secondaryLabel ?? null,
    is_inactive: false,
    client_id: null,
    phone_numbers: [],
    role: null,
    notes: null,
    created_at: '',
    updated_at: '',
    tenant: '',
  } as unknown as IContact;
}

function toPickerUser(option: FieldLookupOption): IUser {
  return {
    user_id: option.id,
    first_name: option.label,
    last_name: '',
    email: option.secondaryLabel ?? '',
    user_type: 'internal',
    is_inactive: false,
    tenant: '',
  } as unknown as IUser;
}

const errorRing = 'border-[rgb(var(--color-status-error))]';

export function FieldInputControl(props: FieldInputControlProps): React.ReactElement | null {
  const {
    id,
    type,
    value,
    onChange,
    options,
    lookup,
    placeholder,
    required,
    disabled,
    name,
    label,
    invalid,
    describedBy,
    labels,
  } = props;
  const definition = getFieldType(type);
  // A type with no registry entry has no control: drawing it as a text box would invite an
  // answer the form can neither validate nor store.
  if (!definition) return null;
  const control = definition.control;
  const selectOptions = (options ?? []).map((option) => ({
    value: option.value,
    label: option.label,
  }));

  switch (control) {
    case 'rating': {
      const choices = ratingChoices(props.rating);
      const selected = typeof value === 'number' ? value : Number(asText(value));
      return (
        <>
          <div
            id={id}
            role="radiogroup"
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            className="flex flex-wrap gap-2"
          >
            {choices.map((choice) => {
              const isSelected = selected === choice.score;
              return (
                <button
                  key={choice.score}
                  id={`${id}-${choice.score}`}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  aria-label={`${choice.score} ${choice.label}`}
                  disabled={disabled}
                  onClick={() => onChange(choice.score)}
                  className={`flex min-w-[4rem] flex-col items-center gap-1 rounded-lg border px-3 py-2 text-center transition-colors ${
                    isSelected
                      ? 'border-[rgb(var(--color-primary-500))] bg-[rgb(var(--color-primary-50))]'
                      : 'border-[rgb(var(--color-border-200))] hover:border-[rgb(var(--color-border-300))]'
                  }`}
                >
                  <span aria-hidden="true" className="text-2xl leading-none">
                    {choice.mark}
                  </span>
                  <span className="text-xs text-[rgb(var(--color-text-700))]">{choice.label}</span>
                </button>
              );
            })}
          </div>
          {name ? <input type="hidden" name={name} value={asText(value)} /> : null}
        </>
      );
    }

    case 'textarea':
      return (
        <TextArea
          id={id}
          name={name}
          label={typeof label === 'string' ? label : undefined}
          value={asText(value)}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder ?? undefined}
          required={required}
          disabled={disabled}
          rows={4}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          wrapperClassName="mb-0"
        />
      );

    // An Equipment answer is picked from the options the portal computed for the requester's
    // client at render time, so it renders as the same searchable select; the stored value is the
    // item reference. Each option carries the item's name and its availability, never an id.
    case 'equipment':
    case 'select':
      return (
        <>
          <SearchableSelect
            id={id}
            options={selectOptions}
            value={asText(value)}
            onChange={(next) => onChange(next)}
            placeholder={placeholder || labels?.selectPlaceholder}
            disabled={disabled}
            required={required}
          />
          {name ? <input type="hidden" name={name} value={asText(value)} /> : null}
        </>
      );

    case 'radio':
      // RadioGroup renders real radio inputs, so it posts on its own: no hidden input.
      return (
        <RadioGroup
          id={id}
          name={name ?? id}
          options={selectOptions}
          value={asText(value)}
          onChange={(next) => onChange(next)}
          required={required}
          disabled={disabled}
        />
      );

    case 'multi-select': {
      const selected = asList(value);
      return (
        <div
          id={id}
          role="group"
          aria-required={required || undefined}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          className="space-y-1.5"
        >
          {selectOptions.map((option) => (
            <Checkbox
              key={option.value}
              id={`${id}-${option.value}`}
              label={option.label}
              checked={selected.includes(option.value)}
              disabled={disabled}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...selected, option.value]
                    : selected.filter((entry) => entry !== option.value)
                )
              }
            />
          ))}
          {name
            ? selected.map((entry) => (
                <input key={entry} type="hidden" name={name} value={entry} />
              ))
            : null}
        </div>
      );
    }

    case 'checkbox':
      return (
        <Checkbox
          id={id}
          name={name}
          label={label}
          checked={value === true}
          onChange={(event) => onChange(event.target.checked)}
          required={required}
          disabled={disabled}
        />
      );

    case 'date': {
      const current = parseFieldDate(value);
      return (
        <>
          <DatePicker
            id={id}
            value={current}
            onChange={(date) => onChange(toIsoDateString(date))}
            clearable
            required={required}
            disabled={disabled}
            placeholder={placeholder || labels?.datePlaceholder}
          />
          {name ? <input type="hidden" name={name} value={toIsoDateString(current)} /> : null}
        </>
      );
    }

    case 'date-time': {
      const current = parseFieldDate(value);
      return (
        <>
          <DateTimePicker
            id={id}
            value={current}
            onChange={(date) => onChange(date ? date.toISOString() : '')}
            clearable
            required={required}
            disabled={disabled}
            placeholder={placeholder || labels?.datePlaceholder}
          />
          {name ? <input type="hidden" name={name} value={asText(value)} /> : null}
        </>
      );
    }

    case 'file':
      return (
        <Input
          id={id}
          name={name}
          type="file"
          label={typeof label === 'string' ? label : undefined}
          required={required}
          disabled={disabled}
          // The file itself rides the native form post; what is reported here is the picked
          // names, so a consumer with no form around it (a preview) can still tell a required
          // upload has been answered. No files picked reads as no answer.
          onChange={(event) => {
            const names = Array.from(event.target.files ?? []).map((file) => file.name);
            onChange(names.length > 0 ? names : undefined);
          }}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          containerClassName="mb-0"
        />
      );

    case 'lookup': {
      const choices = lookup?.options ?? [];
      const selectedId = asText(value);
      return (
        <>
          {lookup?.entity === 'user' ? (
            <UserPicker
              id={id}
              labelStyle="none"
              value={selectedId}
              onValueChange={(next) => onChange(next)}
              users={choices.map(toPickerUser)}
              userTypeFilter="internal"
              placeholder={placeholder || labels?.selectPlaceholder}
              buttonWidth="full"
              disabled={disabled}
              modal={false}
            />
          ) : (
            <ContactPicker
              id={id}
              contacts={choices.map(toPickerContact)}
              value={selectedId}
              onValueChange={(next) => onChange(next)}
              placeholder={placeholder || labels?.selectPlaceholder}
              buttonWidth="full"
              disabled={disabled}
              modal={false}
            />
          )}
          {name ? <input type="hidden" name={name} value={selectedId} /> : null}
        </>
      );
    }

    case 'none':
      return null;

    case 'number':
      return (
        <>
          <NumericInput
            id={id}
            label={typeof label === 'string' ? label : undefined}
            value={textToNumber(asText(value))}
            onChange={(next) => onChange(numberToText(next))}
            maxDecimals={20}
            placeholder={placeholder || undefined}
            required={required}
            disabled={disabled}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            className={invalid ? errorRing : undefined}
            containerClassName="mb-0"
          />
          {/* The field shows the reader's own decimal sign; a posted form gets the plain number. */}
          {name ? <input type="hidden" name={name} value={asText(value)} /> : null}
        </>
      );

    default: {
      const htmlType =
        control === 'email' ? 'email' : control === 'url' ? 'url' : control === 'phone' ? 'tel' : 'text';
      return (
        <Input
          id={id}
          name={name}
          type={htmlType}
          label={typeof label === 'string' ? label : undefined}
          value={asText(value)}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder ?? undefined}
          required={required}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          className={invalid ? errorRing : undefined}
          containerClassName="mb-0"
        />
      );
    }
  }
}
