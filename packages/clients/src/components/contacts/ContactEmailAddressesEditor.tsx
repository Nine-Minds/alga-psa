'use client';

import { useInForm } from '@alga-psa/ui/components/FormContext';
import { FormFieldBoundary } from '@alga-psa/ui/components/FormFieldContext';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ContactEmailAddressInput,
  ContactEmailCanonicalType,
  IContactEmailAddress,
} from '@alga-psa/types';
import { CONTACT_EMAIL_CANONICAL_TYPES } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Card } from '@alga-psa/ui/components/Card';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ArrowDown, ArrowUp, Check, Pencil, Trash2 } from 'lucide-react';
import { englishPhoneFallback } from './ContactPhoneNumbersEditor';

type EditableAdditionalEmailRow = ContactEmailAddressInput & {
  _localId?: string;
};

type ContactEmailRowInput = ContactEmailAddressInput | IContactEmailAddress;

export type ContactEmailAddressesEditorValue = {
  email?: string | null;
  primary_email_canonical_type?: ContactEmailCanonicalType | null;
  primary_email_custom_type?: string | null;
  primary_email_custom_type_id?: string | null;
  primary_email_type?: string | null;
  additional_email_addresses?: ContactEmailRowInput[];
};

export type ContactEmailAddressesEditorChange = {
  email: string;
  primary_email_canonical_type: ContactEmailCanonicalType | null;
  primary_email_custom_type: string | null;
  additional_email_addresses: ContactEmailAddressInput[];
};

type NormalizedContactEmailAddresses = ContactEmailAddressesEditorChange;

const CANONICAL_EMAIL_TYPES: readonly ContactEmailCanonicalType[] = CONTACT_EMAIL_CANONICAL_TYPES ?? [];

type TranslateFn = (key: string, options?: { defaultValue?: string;[key: string]: unknown }) => string;

function buildEmailTypeOptions(t: TranslateFn): Array<{ value: string; label: string }> {
  return [
    ...CANONICAL_EMAIL_TYPES.map((value) => ({
      value,
      label: t(`contactEmailAddressesEditor.emailTypes.${value}`, {
        defaultValue: value.charAt(0).toUpperCase() + value.slice(1),
      }),
    })),
    {
      value: 'custom',
      label: t('contactEmailAddressesEditor.emailTypes.custom', { defaultValue: 'Custom' }),
    },
  ];
}

const EMAIL_ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeCustomTypeLabel(label: string | null | undefined): string {
  return (label ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeEmailAddress(emailAddress: string | null | undefined): string {
  return (emailAddress ?? '').trim().toLowerCase();
}

function createRowLocalId(index: number): string {
  return `email-row-${index}-${Math.random().toString(36).slice(2, 9)}`;
}

function isCanonicalEmailType(value: string | null | undefined): value is ContactEmailCanonicalType {
  return CANONICAL_EMAIL_TYPES.includes((value ?? '') as ContactEmailCanonicalType);
}

function normalizeAdditionalEmailRowForDraft(
  row: ContactEmailRowInput,
  index: number,
  localId?: string
): EditableAdditionalEmailRow {
  const isCustomType = row.canonical_type === null;
  const customType = isCustomType ? (row.custom_type ?? '') : null;

  return {
    contact_additional_email_address_id: row.contact_additional_email_address_id,
    email_address: row.email_address ?? '',
    canonical_type: isCustomType ? null : row.canonical_type ?? 'work',
    custom_type: customType,
    display_order: row.display_order ?? index,
    _localId: localId ?? row.contact_additional_email_address_id ?? createRowLocalId(index),
  };
}

function buildEditableAdditionalEmailRows(
  rows: Array<ContactEmailRowInput | EditableAdditionalEmailRow>,
  previousRows: EditableAdditionalEmailRow[] = []
): EditableAdditionalEmailRow[] {
  return rows.map((row, index) => {
    const previousRow = previousRows.find((candidate) => {
      if (row.contact_additional_email_address_id && candidate.contact_additional_email_address_id) {
        return candidate.contact_additional_email_address_id === row.contact_additional_email_address_id;
      }

      return candidate.display_order === (row.display_order ?? index);
    });

    return normalizeAdditionalEmailRowForDraft(row, index, previousRow?._localId);
  });
}

function createEmptyAdditionalEmailRow(): EditableAdditionalEmailRow {
  return {
    email_address: '',
    canonical_type: 'work',
    custom_type: null,
    display_order: 0,
    _localId: createRowLocalId(0),
  };
}

export function normalizeDraftContactEmailAddresses(
  value: ContactEmailAddressesEditorValue
): NormalizedContactEmailAddresses {
  const primaryEmail = value.email?.trim() ?? '';
  const primaryCustomType = value.primary_email_custom_type?.trim()
    ?? (value.primary_email_canonical_type === null ? value.primary_email_type?.trim() ?? '' : '');
  const primaryIsCustom = Boolean(
    value.primary_email_canonical_type === null
    || primaryCustomType
    || value.primary_email_custom_type_id
  );

  return {
    email: primaryEmail,
    primary_email_canonical_type: primaryIsCustom ? null : (value.primary_email_canonical_type ?? 'work'),
    primary_email_custom_type: primaryIsCustom ? (primaryCustomType || null) : null,
    additional_email_addresses: (value.additional_email_addresses ?? []).map((row, index) => {
      const isCustomType = row.canonical_type === null;
      return {
        contact_additional_email_address_id: row.contact_additional_email_address_id,
        email_address: row.email_address?.trim() ?? '',
        canonical_type: isCustomType ? null : row.canonical_type ?? 'work',
        custom_type: isCustomType ? (row.custom_type?.trim() ?? '') : null,
        display_order: index,
      };
    }),
  };
}

function hasEmailRowContent(row: ContactEmailAddressInput): boolean {
  return Boolean(row.email_address?.trim() || row.custom_type?.trim() || row.canonical_type);
}

export function compactContactEmailAddresses(
  value: ContactEmailAddressesEditorValue
): ContactEmailAddressesEditorChange {
  const normalized = normalizeDraftContactEmailAddresses(value);
  return {
    ...normalized,
    additional_email_addresses: normalized.additional_email_addresses
      .filter(hasEmailRowContent)
      .map((row, index) => ({
        ...row,
        display_order: index,
      })),
  };
}

export function moveContactEmailRows(
  rows: EditableAdditionalEmailRow[],
  index: number,
  direction: -1 | 1
): EditableAdditionalEmailRow[] {
  const targetIndex = index + direction;
  if (targetIndex < 0 || targetIndex >= rows.length) {
    return rows;
  }

  const nextRows = [...rows];
  const [row] = nextRows.splice(index, 1);
  nextRows.splice(targetIndex, 0, row);
  return nextRows.map((entry, rowIndex) => ({
    ...entry,
    display_order: rowIndex,
  }));
}

export function promoteContactEmailRow(
  value: ContactEmailAddressesEditorValue,
  index: number
): ContactEmailAddressesEditorChange {
  const normalized = compactContactEmailAddresses(value);
  const rowToPromote = normalized.additional_email_addresses[index];
  if (!rowToPromote) {
    return normalized;
  }

  const remainingRows = normalized.additional_email_addresses.filter((_, rowIndex) => rowIndex !== index);
  return {
    email: rowToPromote.email_address,
    primary_email_canonical_type: rowToPromote.canonical_type ?? null,
    primary_email_custom_type: rowToPromote.custom_type?.trim() || null,
    additional_email_addresses: [
      ...remainingRows,
      {
        email_address: normalized.email,
        canonical_type: normalized.primary_email_canonical_type,
        custom_type: normalized.primary_email_custom_type,
        display_order: remainingRows.length,
      },
    ],
  };
}

/**
 * A saved contact whose primary address is being overwritten may keep the old address as an
 * additional one; the option is only worth showing while the two differ.
 */
export function shouldOfferKeepOldPrimaryEmail(
  savedPrimaryEmail: string | null | undefined,
  primaryEmail: string | null | undefined
): boolean {
  const normalizedSavedEmail = normalizeEmailAddress(savedPrimaryEmail);
  const normalizedPrimaryEmail = normalizeEmailAddress(primaryEmail);
  if (!normalizedSavedEmail || !normalizedPrimaryEmail) {
    return false;
  }

  return normalizedSavedEmail !== normalizedPrimaryEmail;
}

export function appendKeptOldPrimaryEmail(
  value: ContactEmailAddressesEditorChange,
  oldPrimaryEmail: string | null | undefined
): ContactEmailAddressesEditorChange {
  const normalizedOldEmail = normalizeEmailAddress(oldPrimaryEmail);
  if (!normalizedOldEmail || normalizedOldEmail === normalizeEmailAddress(value.email)) {
    return value;
  }

  const alreadyPresent = value.additional_email_addresses.some(
    (row) => normalizeEmailAddress(row.email_address) === normalizedOldEmail
  );
  if (alreadyPresent) {
    return value;
  }

  // The kept row carries the label shown on the primary row it is leaving.
  const keptCustomType = value.primary_email_canonical_type === null
    ? (value.primary_email_custom_type?.trim() || null)
    : null;

  return {
    ...value,
    additional_email_addresses: [
      ...value.additional_email_addresses,
      {
        email_address: (oldPrimaryEmail ?? '').trim(),
        canonical_type: keptCustomType ? null : (value.primary_email_canonical_type ?? 'work'),
        custom_type: keptCustomType,
        display_order: value.additional_email_addresses.length,
      },
    ],
  };
}

// The row index is kept next to the message, because the message is translated.
interface ContactEmailValidationIssue {
  rowIndex: number | null;
  field: 'address' | 'customLabel';
  message: string;
}

function collectContactEmailValidationIssues(
  value: ContactEmailAddressesEditorValue,
  t: TranslateFn
): ContactEmailValidationIssue[] {
  const normalized = normalizeDraftContactEmailAddresses(value);
  const issues: ContactEmailValidationIssue[] = [];
  const enterEmail = t('msp/contacts:contactEmailAddressesEditor.validation.enterEmail', {
    defaultValue: 'Enter an email address.',
  });
  const enterValidEmail = t('msp/contacts:contactEmailAddressesEditor.validation.enterValidEmail', {
    defaultValue: 'Enter a valid email address.',
  });
  const enterCustomLabel = t('msp/contacts:contactEmailAddressesEditor.validation.enterCustomLabel', {
    defaultValue: 'Enter a custom email label.',
  });
  const typePickerHint = t('msp/contacts:contactEmailAddressesEditor.validation.useTypePicker', {
    defaultValue: 'Use the canonical type picker for this label.',
  });
  const primaryLabel = t('msp/contacts:contactEmailAddressesEditor.primary.title', { defaultValue: 'Primary email' });
  const pushIssue = (rowIndex: number | null, label: string, message: string, field: ContactEmailValidationIssue['field'] = 'address') => issues.push({
    rowIndex,
    field,
    message: t('msp/contacts:contactEmailAddressesEditor.validation.labeledMessage', {
      label,
      message,
      defaultValue: '{{label}}: {{message}}',
    }),
  });
  const pushPrimary = (message: string) => pushIssue(null, primaryLabel, message);
  const normalizedPrimaryEmail = normalizeEmailAddress(normalized.email);

  if (!normalized.email) {
    pushPrimary(enterEmail);
  } else if (!EMAIL_ADDRESS_PATTERN.test(normalized.email)) {
    pushPrimary(enterValidEmail);
  }

  if (normalized.primary_email_canonical_type === null) {
    const primaryCustomType = normalized.primary_email_custom_type?.trim() ?? '';
    if (!primaryCustomType) {
      pushIssue(null, primaryLabel, enterCustomLabel, 'customLabel');
    } else if (isCanonicalEmailType(normalizeCustomTypeLabel(primaryCustomType))) {
      pushIssue(null, primaryLabel, typePickerHint, 'customLabel');
    }
  }

  const seenAdditionalEmails = new Set<string>();

  normalized.additional_email_addresses.forEach((row, index) => {
    // Keep the draft index for focus even when a blank custom row is omitted on save.
    if (!hasEmailRowContent(row)) return;
    const rowLabel = t('msp/contacts:contactEmailAddressesEditor.row.title', {
      number: index + 1,
      defaultValue: 'Additional email {{number}}',
    });
    const pushRow = (message: string) => pushIssue(index, rowLabel, message);
    const normalizedRowEmail = normalizeEmailAddress(row.email_address);

    if (!row.email_address) {
      pushRow(enterEmail);
    } else if (!EMAIL_ADDRESS_PATTERN.test(row.email_address)) {
      pushRow(enterValidEmail);
    } else if (normalizedRowEmail === normalizedPrimaryEmail) {
      pushRow(t('msp/contacts:contactEmailAddressesEditor.validation.matchesPrimary', {
        defaultValue: 'Additional email cannot match the primary email.',
      }));
    } else if (seenAdditionalEmails.has(normalizedRowEmail)) {
      pushRow(t('msp/contacts:contactEmailAddressesEditor.validation.duplicate', {
        defaultValue: 'Additional email addresses must be unique.',
      }));
    } else {
      seenAdditionalEmails.add(normalizedRowEmail);
    }

    if (row.canonical_type === null) {
      const customType = row.custom_type?.trim() ?? '';
      if (!customType) {
        pushIssue(index, rowLabel, enterCustomLabel, 'customLabel');
        return;
      }

      const normalizedCustomType = normalizeCustomTypeLabel(customType);
      if (isCanonicalEmailType(normalizedCustomType)) {
        pushIssue(index, rowLabel, typePickerHint, 'customLabel');
      }
    }
  });

  return issues;
}

export function validateContactEmailAddresses(
  value: ContactEmailAddressesEditorValue,
  t: TranslateFn = englishPhoneFallback
): string[] {
  return Array.from(new Set(collectContactEmailValidationIssues(value, t).map((issue) => issue.message)));
}

function buildContactEmailAddressesSignature(
  value: ContactEmailAddressesEditorChange
): string {
  return JSON.stringify(value);
}

function getRowKey(row: EditableAdditionalEmailRow, index: number): string {
  if (row.contact_additional_email_address_id) {
    return `persisted:${row.contact_additional_email_address_id}`;
  }

  return `local:${row._localId ?? `${index}`}`;
}

function getEmailRowLabel(row: ContactEmailRowInput, t: TranslateFn): string {
  if (row.canonical_type === null) {
    return row.custom_type?.trim()
      || t('contactEmailAddressesEditor.emailTypes.custom', { defaultValue: 'Custom' });
  }

  const canonicalType = row.canonical_type ?? 'work';
  return t(`contactEmailAddressesEditor.emailTypes.${canonicalType}`, {
    defaultValue: canonicalType.charAt(0).toUpperCase() + canonicalType.slice(1),
  });
}

function getVisibleValidationErrors(
  issues: ContactEmailValidationIssue[],
  rows: EditableAdditionalEmailRow[],
  touchedRowKeys: Set<string>
): string[] {
  if (touchedRowKeys.size === 0) {
    return [];
  }

  const messages = issues
    .filter(({ rowIndex }) => {
      if (rowIndex === null || rowIndex >= rows.length) {
        return false;
      }

      return touchedRowKeys.has(getRowKey(rows[rowIndex]!, rowIndex));
    })
    .map((issue) => issue.message);
  return Array.from(new Set(messages));
}

function buildCustomTypeOptions(customTypeSuggestions: string[]): Array<{ value: string; label: string }> {
  return Array.from(
    new Map(
      customTypeSuggestions
        .map((suggestion) => suggestion.trim())
        .filter(Boolean)
        .map((suggestion) => [normalizeCustomTypeLabel(suggestion), suggestion] as const)
    ).values()
  ).map((suggestion) => ({
    value: suggestion,
    label: suggestion,
  }));
}

interface ContactEmailRowProps {
  id: string;
  index: number;
  row: EditableAdditionalEmailRow;
  customTypeSuggestions: string[];
  disabled?: boolean;
  addressError?: string;
  customLabelError?: string;
  compact?: boolean;
  isExpanded?: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  showReorderControls: boolean;
  onChange: (updates: Partial<EditableAdditionalEmailRow>) => void;
  onBlur: () => void;
  onToggleExpanded?: () => void;
  onPromote: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
}

const ContactAdditionalEmailRow: React.FC<ContactEmailRowProps> = ({
  id,
  index,
  row,
  customTypeSuggestions,
  disabled = false,
  addressError,
  customLabelError,
  compact = false,
  isExpanded = true,
  canMoveUp,
  canMoveDown,
  showReorderControls,
  onChange,
  onBlur,
  onToggleExpanded,
  onPromote,
  onMoveUp,
  onMoveDown,
  onRemove,
}) => {
  const { t } = useTranslation('msp/contacts');
  const typeValue = row.canonical_type === null ? 'custom' : row.canonical_type ?? 'work';
  const summaryLabel = getEmailRowLabel(row, t);
  const summaryEmail = row.email_address?.trim()
    || t('contactEmailAddressesEditor.row.noEmailYet', { defaultValue: 'No email entered yet' });
  const emailTypeOptions = useMemo(() => buildEmailTypeOptions(t), [t]);
  const customTypeOptions = useMemo(
    () => buildCustomTypeOptions(customTypeSuggestions),
    [customTypeSuggestions]
  );

  if (compact && !isExpanded) {
    return (
      <Card className="border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-tile" data-testid={`${id}-row-${index}`}>
        <div className="flex flex-col gap-toolbar lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 space-y-fact">
            <div className="flex flex-wrap items-center gap-toolbar">
              <span className="chip-primary inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium uppercase tracking-[0.08em]">
                {summaryLabel}
              </span>
              <span className="text-xs text-[rgb(var(--color-text-500))]">
                {t('contactEmailAddressesEditor.row.title', { number: index + 1, defaultValue: `Additional email ${index + 1}` })}
              </span>
            </div>
            <div className="truncate text-sm font-medium text-[rgb(var(--color-text-900))]">
              {summaryEmail}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-toolbar lg:justify-end">
            <RadioGroup
              id={`${id}-default-${index}`}
              name={`${id}-default-email`}
              value={undefined}
              onChange={() => onPromote()}
              options={[
                {
                  value: `email-${index}`,
                  label: t('contactEmailAddressesEditor.row.defaultLabel', { defaultValue: 'Default' }),
                },
              ]}
              orientation="horizontal"
              className="gap-2"
              disabled={disabled}
            />
            <Button
              id={`${id}-toggle-${index}`}
              type="button"
              variant="ghost"
              size="sm"
              onClick={onToggleExpanded}
              disabled={disabled}
              className="inline-flex items-center gap-1.5"
              aria-label={t('contactEmailAddressesEditor.row.edit', { number: index + 1, defaultValue: `Edit additional email ${index + 1}` })}
            >
              <Pencil className="h-4 w-4" />
              {t('contactEmailAddressesEditor.row.editLabel', { defaultValue: 'Edit' })}
            </Button>
            {showReorderControls && (
              <>
                <Button
                  id={`${id}-move-up-${index}`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onMoveUp}
                  disabled={disabled || !canMoveUp}
                  aria-label={t('contactEmailAddressesEditor.row.moveUp', { number: index + 1, defaultValue: `Move additional email ${index + 1} up` })}
                >
                  <ArrowUp className="h-4 w-4" />
                </Button>
                <Button
                  id={`${id}-move-down-${index}`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onMoveDown}
                  disabled={disabled || !canMoveDown}
                  aria-label={t('contactEmailAddressesEditor.row.moveDown', { number: index + 1, defaultValue: `Move additional email ${index + 1} down` })}
                >
                  <ArrowDown className="h-4 w-4" />
                </Button>
              </>
            )}
            <Button
              id={`${id}-remove-${index}`}
              type="button"
              variant="ghost"
              size="sm"
              onClick={onRemove}
              disabled={disabled}
              aria-label={t('contactEmailAddressesEditor.row.remove', { number: index + 1, defaultValue: `Remove additional email ${index + 1}` })}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card className="p-tile" data-testid={`${id}-row-${index}`}>
      <div className="grid gap-block lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
        <div>
          <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">
            {t('contactEmailAddressesEditor.row.title', { number: index + 1, defaultValue: `Additional email ${index + 1}` })}
          </div>
          <div className="text-xs text-muted-foreground">
            {t('contactEmailAddressesEditor.row.secondaryDescription', { defaultValue: 'Stored as a non-default email address' })}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-toolbar lg:justify-end">
          <RadioGroup
            id={`${id}-default-expanded-${index}`}
            name={`${id}-default-email`}
            value={undefined}
            onChange={() => onPromote()}
            options={[
              {
                value: `email-${index}`,
                label: t('contactEmailAddressesEditor.row.defaultLabel', { defaultValue: 'Default' }),
              },
            ]}
            orientation="horizontal"
            className="gap-2"
            disabled={disabled}
          />
          {compact && (
            <Button
              id={`${id}-toggle-${index}`}
              type="button"
              variant="ghost"
              size="sm"
              onClick={onToggleExpanded}
              disabled={disabled}
              className="inline-flex items-center gap-1.5"
              aria-label={t('contactEmailAddressesEditor.row.done', { number: index + 1, defaultValue: `Done editing additional email ${index + 1}` })}
            >
              <Check className="h-4 w-4" />
              {t('contactEmailAddressesEditor.row.doneLabel', { defaultValue: 'Done' })}
            </Button>
          )}
          {showReorderControls && (
            <>
              <Button
                id={`${id}-move-up-${index}`}
                type="button"
                variant="ghost"
                size="sm"
                onClick={onMoveUp}
                disabled={disabled || !canMoveUp}
                aria-label={t('contactEmailAddressesEditor.row.moveUp', { number: index + 1, defaultValue: `Move additional email ${index + 1} up` })}
              >
                <ArrowUp className="h-4 w-4" />
              </Button>
              <Button
                id={`${id}-move-down-${index}`}
                type="button"
                variant="ghost"
                size="sm"
                onClick={onMoveDown}
                disabled={disabled || !canMoveDown}
                aria-label={t('contactEmailAddressesEditor.row.moveDown', { number: index + 1, defaultValue: `Move additional email ${index + 1} down` })}
              >
                <ArrowDown className="h-4 w-4" />
              </Button>
            </>
          )}
          <Button
            id={`${id}-remove-${index}`}
            type="button"
            variant="ghost"
            size="sm"
            onClick={onRemove}
            disabled={disabled}
            aria-label={t('contactEmailAddressesEditor.row.remove', { number: index + 1, defaultValue: `Remove additional email ${index + 1}` })}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="mt-head grid gap-field xl:grid-cols-[minmax(0,1.6fr)_minmax(240px,0.9fr)] xl:items-start">
        <FormField label={t('contactEmailAddressesEditor.fields.emailAddress', { defaultValue: 'Email address' })} error={addressError}>
          <Input
            id={`${id}-email-${index}`}
            type="email"
            value={row.email_address ?? ''}
            onChange={(event) => onChange({ email_address: event.target.value })}
            onBlur={onBlur}
            placeholder={t('contactEmailAddressesEditor.fields.emailPlaceholder', { defaultValue: 'name@example.com' })}
            disabled={disabled}
          />
        </FormField>
        <div className="space-y-label">
          <FormField label={t('contactEmailAddressesEditor.fields.emailLabel', { defaultValue: 'Email label' })}>
            <CustomSelect
            id={`${id}-type-${index}`}
            value={typeValue}
            onValueChange={(nextValue) => {
              if (nextValue === 'custom') {
                onChange({ canonical_type: null, custom_type: row.custom_type ?? '' });
                return;
              }

              onChange({
                canonical_type: nextValue as ContactEmailCanonicalType,
                custom_type: null,
              });
            }}
            options={emailTypeOptions}
            disabled={disabled}
            className="rounded-md"
          />
          </FormField>
          {typeValue === 'custom' && (
            <FormField label={t('contactEmailAddressesEditor.fields.customEmailLabel', { defaultValue: 'Custom email label' })} error={customLabelError}>
              <SearchableSelect
                id={`${id}-custom-type-${index}`}
                value={row.custom_type ?? ''}
                onChange={(nextValue) => onChange({ canonical_type: null, custom_type: nextValue })}
                options={customTypeOptions}
                placeholder={t('contactEmailAddressesEditor.fields.customTypePlaceholder', { defaultValue: 'Select or enter a custom email label' })}
                searchPlaceholder={t('contactEmailAddressesEditor.fields.customTypeSearchPlaceholder', { defaultValue: 'Search or enter a custom email label...' })}
                emptyMessage={t('contactEmailAddressesEditor.fields.customTypeEmpty', { defaultValue: 'No matching custom email labels.' })}
                allowCustomValue={true}
                customValueLabel={(nextValue) => t('contactEmailAddressesEditor.fields.customTypeUseValue', { value: nextValue, defaultValue: `Use "${nextValue}"` })}
                disabled={disabled}
                className="rounded-md"
                dropdownMode="overlay"
              />
            </FormField>
          )}
        </div>
      </div>
    </Card>
  );
};

interface ContactEmailAddressesEditorProps {
  id: string;
  /** When set, used as the DOM id for the primary email input (default: `${id}-primary-email`). */
  primaryEmailInputId?: string;
  primaryEmailRequired?: boolean;
  compactAdditionalRows?: boolean;
  /**
   * The contact's stored primary address. Only an existing contact has one, and it turns a
   * correction of the primary input into an offer to keep the old address as an additional one.
   */
  savedPrimaryEmail?: string | null;
  value: ContactEmailAddressesEditorValue;
  onChange: (value: ContactEmailAddressesEditorChange) => void;
  customTypeSuggestions?: string[];
  disabled?: boolean;
  errorMessages?: string[];
  emailConflict?: { address: string; message: string } | null;
  onValidationChange?: (errors: string[]) => void;
}

const ContactEmailAddressesEditor: React.FC<ContactEmailAddressesEditorProps> = ({
  id,
  primaryEmailInputId,
  primaryEmailRequired = false,
  compactAdditionalRows = false,
  savedPrimaryEmail,
  value,
  onChange,
  customTypeSuggestions = [],
  disabled = false,
  errorMessages,
  emailConflict,
  onValidationChange,
}) => {
  const { t } = useTranslation('msp/contacts');
  const emailTypeOptions = useMemo(() => buildEmailTypeOptions(t), [t]);
  const primaryEmailDomId = primaryEmailInputId ?? `${id}-primary-email`;
  const normalizedValue = useMemo(() => normalizeDraftContactEmailAddresses(value), [value]);
  const [primaryEmail, setPrimaryEmail] = useState(normalizedValue.email);
  const [primaryCanonicalType, setPrimaryCanonicalType] = useState<ContactEmailCanonicalType | null>(
    normalizedValue.primary_email_canonical_type
  );
  const [primaryCustomType, setPrimaryCustomType] = useState(normalizedValue.primary_email_custom_type);
  const [draftRows, setDraftRows] = useState<EditableAdditionalEmailRow[]>(
    () => buildEditableAdditionalEmailRows(normalizedValue.additional_email_addresses)
  );
  const [keepOldPrimaryEmail, setKeepOldPrimaryEmail] = useState(false);
  const [touchedRowKeys, setTouchedRowKeys] = useState<Set<string>>(new Set());
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const promoteAnimationCleanupsRef = useRef<Array<() => void>>([]);
  const lastEmittedSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      promoteAnimationCleanupsRef.current.forEach((cleanup) => cleanup());
      promoteAnimationCleanupsRef.current = [];
    };
  }, []);

  useEffect(() => {
    const externalSignature = buildContactEmailAddressesSignature(normalizedValue);
    if (externalSignature === lastEmittedSignatureRef.current) {
      return;
    }

    setPrimaryEmail(normalizedValue.email);
    setPrimaryCanonicalType(normalizedValue.primary_email_canonical_type);
    setPrimaryCustomType(normalizedValue.primary_email_custom_type);
    setDraftRows((previousRows) => buildEditableAdditionalEmailRows(normalizedValue.additional_email_addresses, previousRows));
  }, [normalizedValue]);

  const currentValue = useMemo<ContactEmailAddressesEditorChange>(() => ({
    email: primaryEmail,
    primary_email_canonical_type: primaryCanonicalType,
    primary_email_custom_type: primaryCanonicalType === null ? (primaryCustomType?.trim() || null) : null,
    additional_email_addresses: draftRows.map((row, index) => ({
      contact_additional_email_address_id: row.contact_additional_email_address_id,
      email_address: row.email_address?.trim() ?? '',
      canonical_type: row.canonical_type === null ? null : row.canonical_type ?? 'work',
      custom_type: row.canonical_type === null ? (row.custom_type?.trim() || '') : null,
      display_order: index,
    })),
  }), [draftRows, primaryCanonicalType, primaryCustomType, primaryEmail]);

  const validationIssues = useMemo(
    () => collectContactEmailValidationIssues(currentValue, t),
    [currentValue, t]
  );
  const validationErrors = useMemo(
    () => Array.from(new Set(validationIssues.map((issue) => issue.message))),
    [validationIssues]
  );
  const visibleValidationErrors = useMemo(
    () => getVisibleValidationErrors(validationIssues, draftRows, touchedRowKeys),
    [draftRows, touchedRowKeys, validationIssues]
  );
  const displayedErrors = errorMessages ?? visibleValidationErrors;
  const primaryCustomTypeOptions = useMemo(
    () => buildCustomTypeOptions(customTypeSuggestions),
    [customTypeSuggestions]
  );

  useEffect(() => {
    if (onValidationChange) {
      onValidationChange(validationErrors);
    }
  }, [onValidationChange, validationErrors]);

  useEffect(() => {
    setTouchedRowKeys((previousTouchedRowKeys) => {
      if (previousTouchedRowKeys.size === 0) {
        return previousTouchedRowKeys;
      }

      const validRowKeys = new Set(draftRows.map((row, index) => getRowKey(row, index)));
      const nextTouchedRowKeys = new Set(
        Array.from(previousTouchedRowKeys).filter((rowKey) => validRowKeys.has(rowKey))
      );

      return nextTouchedRowKeys.size === previousTouchedRowKeys.size
        ? previousTouchedRowKeys
        : nextTouchedRowKeys;
    });
  }, [draftRows]);

  useEffect(() => {
    if (!compactAdditionalRows) {
      return;
    }

    setExpandedRowKey((previousExpandedRowKey) => {
      if (!previousExpandedRowKey) {
        return previousExpandedRowKey;
      }

      const rowKeyStillExists = draftRows.some((row, index) => getRowKey(row, index) === previousExpandedRowKey);
      return rowKeyStillExists ? previousExpandedRowKey : null;
    });
  }, [compactAdditionalRows, draftRows]);

  const commitValue = (
    nextPrimaryEmail: string,
    nextPrimaryCanonicalType: ContactEmailCanonicalType | null,
    nextPrimaryCustomType: string | null,
    nextRows: EditableAdditionalEmailRow[],
    nextKeepOldPrimaryEmail: boolean = keepOldPrimaryEmail
  ) => {
    const nextValue = compactContactEmailAddresses({
      email: nextPrimaryEmail,
      primary_email_canonical_type: nextPrimaryCanonicalType,
      primary_email_custom_type: nextPrimaryCustomType,
      additional_email_addresses: nextRows,
    });
    // The kept old primary rides along in the emitted payload only: it is not a row the user edits
    // here, it is the address they chose not to lose.
    const emittedValue = nextKeepOldPrimaryEmail
      ? appendKeptOldPrimaryEmail(nextValue, savedPrimaryEmail)
      : nextValue;

    lastEmittedSignatureRef.current = buildContactEmailAddressesSignature(emittedValue);
    setPrimaryEmail(nextValue.email);
    setPrimaryCanonicalType(nextValue.primary_email_canonical_type);
    setPrimaryCustomType(nextValue.primary_email_custom_type);
    setDraftRows(buildEditableAdditionalEmailRows(nextValue.additional_email_addresses, nextRows));
    onChange(emittedValue);
  };

  const handlePrimaryEmailChange = (nextEmail: string) => {
    // Typing the stored address back in withdraws the question.
    const returnedToSavedEmail = normalizeEmailAddress(nextEmail) === normalizeEmailAddress(savedPrimaryEmail);
    const nextKeepOldPrimaryEmail = keepOldPrimaryEmail && !returnedToSavedEmail;
    setKeepOldPrimaryEmail(nextKeepOldPrimaryEmail);
    commitValue(nextEmail, primaryCanonicalType, primaryCustomType, draftRows, nextKeepOldPrimaryEmail);
  };

  const handleKeepOldPrimaryEmailChange = (nextChecked: boolean) => {
    setKeepOldPrimaryEmail(nextChecked);
    commitValue(primaryEmail, primaryCanonicalType, primaryCustomType, draftRows, nextChecked);
  };

  const handlePrimaryTypeChange = (nextValue: string) => {
    if (nextValue === 'custom') {
      commitValue(primaryEmail, null, primaryCustomType ?? '', draftRows);
      return;
    }

    commitValue(primaryEmail, nextValue as ContactEmailCanonicalType, null, draftRows);
  };

  const handlePrimaryCustomTypeChange = (nextValue: string) => {
    commitValue(primaryEmail, null, nextValue, draftRows);
  };

  const handleAdditionalRowChange = (index: number, updates: Partial<EditableAdditionalEmailRow>) => {
    const nextRows = draftRows.map((row, rowIndex) => rowIndex === index ? { ...row, ...updates } : row);
    commitValue(primaryEmail, primaryCanonicalType, primaryCustomType, nextRows);
  };

  const handleAdditionalRowBlur = (index: number) => {
    const row = draftRows[index];
    if (!row) {
      return;
    }

    const rowKey = getRowKey(row, index);
    setTouchedRowKeys((previousTouchedRowKeys) => {
      if (previousTouchedRowKeys.has(rowKey)) {
        return previousTouchedRowKeys;
      }

      const nextTouchedRowKeys = new Set(previousTouchedRowKeys);
      nextTouchedRowKeys.add(rowKey);
      return nextTouchedRowKeys;
    });
  };

  const handlePromote = (index: number) => {
    const canAnimate =
      typeof window !== 'undefined' &&
      typeof document !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const container = containerRef.current;
    const primaryEl = canAnimate && container
      ? container.querySelector<HTMLElement>(`[data-testid="${id}-primary-row"]`)
      : null;
    const rowEl = canAnimate && container
      ? container.querySelector<HTMLElement>(`[data-testid="${id}-additional-row-${index}"]`)
      : null;

    const primaryRect = primaryEl?.getBoundingClientRect() ?? null;
    const rowRect = rowEl?.getBoundingClientRect() ?? null;

    const promoted = promoteContactEmailRow(currentValue, index);
    const nextRows = buildEditableAdditionalEmailRows(promoted.additional_email_addresses);
    commitValue(
      promoted.email,
      promoted.primary_email_canonical_type,
      promoted.primary_email_custom_type,
      nextRows
    );

    if (!container || !primaryEl || !rowEl || !primaryRect || !rowRect || primaryRect.width === 0 || rowRect.width === 0) {
      return;
    }
    const animationContainer = container;

    // Cancel any running promote animations
    promoteAnimationCleanupsRef.current.forEach((cleanup) => cleanup());
    promoteAnimationCleanupsRef.current = [];

    const primaryClone = primaryEl.cloneNode(true) as HTMLElement;
    const rowClone = rowEl.cloneNode(true) as HTMLElement;
    const clones: HTMLElement[] = [primaryClone, rowClone];

    const setupClone = (clone: HTMLElement, rect: DOMRect) => {
      clone.style.position = 'fixed';
      clone.style.top = `${rect.top}px`;
      clone.style.left = `${rect.left}px`;
      clone.style.width = `${rect.width}px`;
      clone.style.height = `${rect.height}px`;
      clone.style.margin = '0';
      clone.style.pointerEvents = 'none';
      clone.style.zIndex = '50';
      clone.style.transformOrigin = 'top left';
      clone.style.transition = 'transform 520ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease-out';
      clone.style.willChange = 'transform, opacity';
      clone.style.boxShadow = '0 16px 36px rgba(0, 0, 0, 0.18)';
      clone.style.borderRadius = window.getComputedStyle(clone).borderRadius || '0.5rem';
      document.body.appendChild(clone);
    };

    setupClone(primaryClone, primaryRect);
    setupClone(rowClone, rowRect);

    let finished = false;
    const timers: number[] = [];
    const cleanup = () => {
      if (finished) return;
      finished = true;
      timers.forEach((timer) => window.clearTimeout(timer));
      clones.forEach((clone) => clone.remove());
      const listIndex = promoteAnimationCleanupsRef.current.indexOf(cleanup);
      if (listIndex >= 0) {
        promoteAnimationCleanupsRef.current.splice(listIndex, 1);
      }
    };
    promoteAnimationCleanupsRef.current.push(cleanup);

    requestAnimationFrame(() => {
      if (finished) return;
      const newPrimaryEl = animationContainer.querySelector<HTMLElement>(`[data-testid="${id}-primary-row"]`);
      const newLastIndex = nextRows.length - 1;
      const newLastRowEl = newLastIndex >= 0
        ? animationContainer.querySelector<HTMLElement>(`[data-testid="${id}-additional-row-${newLastIndex}"]`)
        : null;

      if (!newPrimaryEl || !newLastRowEl) {
        cleanup();
        return;
      }

      const newPrimaryRect = newPrimaryEl.getBoundingClientRect();
      const newLastRect = newLastRowEl.getBoundingClientRect();

      const primaryDx = newLastRect.left - primaryRect.left;
      const primaryDy = newLastRect.top - primaryRect.top;
      const primarySx = Math.max(newLastRect.width / primaryRect.width, 0.05);
      const primarySy = Math.max(newLastRect.height / primaryRect.height, 0.05);

      const rowDx = newPrimaryRect.left - rowRect.left;
      const rowDy = newPrimaryRect.top - rowRect.top;
      const rowSx = Math.max(newPrimaryRect.width / rowRect.width, 0.05);
      const rowSy = Math.max(newPrimaryRect.height / rowRect.height, 0.05);

      primaryClone.style.transform = `translate(${primaryDx}px, ${primaryDy}px) scale(${primarySx}, ${primarySy})`;
      rowClone.style.transform = `translate(${rowDx}px, ${rowDy}px) scale(${rowSx}, ${rowSy})`;
    });

    timers.push(window.setTimeout(() => {
      primaryClone.style.opacity = '0';
      rowClone.style.opacity = '0';
    }, 420));
    timers.push(window.setTimeout(cleanup, 640));
  };

  const handleMove = (index: number, direction: -1 | 1) => {
    commitValue(primaryEmail, primaryCanonicalType, primaryCustomType, moveContactEmailRows(draftRows, index, direction));
  };

  const handleRemove = (index: number) => {
    commitValue(
      primaryEmail,
      primaryCanonicalType,
      primaryCustomType,
      draftRows
        .filter((_, rowIndex) => rowIndex !== index)
        .map((row, rowIndex) => ({
          ...row,
          display_order: rowIndex,
        }))
    );
  };

  const handleAdd = () => {
    const newRow: EditableAdditionalEmailRow = {
      ...createEmptyAdditionalEmailRow(),
      display_order: draftRows.length,
    };

    if (compactAdditionalRows) {
      setExpandedRowKey(getRowKey(newRow, draftRows.length));
    }

    commitValue(
      primaryEmail,
      primaryCanonicalType,
      primaryCustomType,
      [
        ...draftRows,
        newRow,
      ]
    );
  };

  const primaryTypeValue = primaryCanonicalType === null ? 'custom' : primaryCanonicalType ?? 'work';
  const offersKeepOldPrimaryEmail = shouldOfferKeepOldPrimaryEmail(savedPrimaryEmail, primaryEmail);

  const inForm = useInForm();
  const issuesByMessage = new Map(validationIssues.map(issue => [issue.message, issue]));
  const fieldErrors = new Map<number | null, { address?: string; customLabel?: string }>();
  if (inForm) {
    for (const message of displayedErrors) {
      const { rowIndex = null, field = 'address' } = issuesByMessage.get(message) ?? {};
      fieldErrors.set(rowIndex, { ...fieldErrors.get(rowIndex), [field]: message });
    }
    if (emailConflict) {
      const address = normalizeEmailAddress(emailConflict.address);
      const rowIndex = normalizeEmailAddress(primaryEmail) === address
        ? null
        : draftRows.findIndex(row => normalizeEmailAddress(row.email_address) === address);
      if (rowIndex !== -1) {
        fieldErrors.set(rowIndex, { ...fieldErrors.get(rowIndex), address: emailConflict.message });
      }
    }
  }

  const editor = (
    <div ref={containerRef} className="space-y-head">
      <div className={inForm ? "flex justify-end" : "flex items-center justify-between gap-field"}>
        {!inForm && (
          <div>
            <Label className="text-sm font-medium text-gray-900">
              {t('contactEmailAddressesEditor.title', { defaultValue: 'Email addresses' })}
            </Label>
            <p className="text-xs text-gray-500">
              {t('contactEmailAddressesEditor.description', { defaultValue: 'Add one or more email addresses and choose exactly one default.' })}
            </p>
          </div>
        )}
        <CreateButton
          id={`${id}-add`}
          type="button"
          variant="secondary"
          size="sm"
          onClick={handleAdd}
          disabled={disabled}
          label={t('contactEmailAddressesEditor.actions.addEmail', { defaultValue: 'Add email' })}
        />
      </div>

      <Card className="p-tile" data-testid={`${id}-primary-row`}>
        <div className="grid gap-block lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
          <div>
            <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">
              {t('contactEmailAddressesEditor.primary.title', { defaultValue: 'Primary email' })}
            </div>
            <div className="text-xs text-muted-foreground">
              {t('contactEmailAddressesEditor.primary.description', { defaultValue: 'This remains the default address stored on the contact record' })}
            </div>
          </div>
          <RadioGroup
            id={`${id}-default-primary`}
            name={`${id}-default-email`}
            value="email-primary"
            onChange={() => {}}
            options={[
              {
                value: 'email-primary',
                label: t('contactEmailAddressesEditor.row.defaultLabel', { defaultValue: 'Default' }),
              },
            ]}
            orientation="horizontal"
            className="gap-2"
            disabled={disabled}
          />
        </div>

        <div className="mt-head grid gap-field xl:grid-cols-[minmax(0,1.6fr)_minmax(240px,0.9fr)] xl:items-start">
          <div className="space-y-label">
            <FormField
              label={t('contactEmailAddressesEditor.fields.emailAddress', { defaultValue: 'Email address' })}
              required={primaryEmailRequired}
              error={fieldErrors.get(null)?.address}
            >
              <Input
                id={primaryEmailDomId}
                type="email"
                value={primaryEmail}
                onChange={(event) => handlePrimaryEmailChange(event.target.value)}
                placeholder={t('contactEmailAddressesEditor.fields.emailPlaceholder', { defaultValue: 'name@example.com' })}
                disabled={disabled}
              />
            </FormField>
            {offersKeepOldPrimaryEmail && (
              <FormField layout="inline" label={t('contactEmailAddressesEditor.primary.keepOldEmail', {
                  email: (savedPrimaryEmail ?? '').trim(),
                  defaultValue: `Keep ${(savedPrimaryEmail ?? '').trim()} as an additional email`,
                })}>
                <Checkbox
                id={`${id}-keep-old-primary-email`}
                containerClassName="pt-1"
                checked={keepOldPrimaryEmail}
                onChange={(event) => handleKeepOldPrimaryEmailChange(event.target.checked)}
                disabled={disabled}
              />
              </FormField>
            )}
          </div>
          <div className="space-y-label">
            <FormField label={t('contactEmailAddressesEditor.fields.emailLabel', { defaultValue: 'Email label' })}>
              <CustomSelect
              id={`${id}-primary-type`}
              value={primaryTypeValue}
              onValueChange={handlePrimaryTypeChange}
              options={emailTypeOptions}
              disabled={disabled}
              className="rounded-md"
            />
            </FormField>
            {primaryTypeValue === 'custom' && (
              <FormField
                label={t('contactEmailAddressesEditor.fields.customEmailLabel', { defaultValue: 'Custom email label' })}
                error={fieldErrors.get(null)?.customLabel}
              >
                <SearchableSelect
                  id={`${id}-primary-custom-type`}
                  value={primaryCustomType ?? ''}
                  onChange={handlePrimaryCustomTypeChange}
                  options={primaryCustomTypeOptions}
                  placeholder={t('contactEmailAddressesEditor.fields.customTypePlaceholder', { defaultValue: 'Select or enter a custom email label' })}
                  searchPlaceholder={t('contactEmailAddressesEditor.fields.customTypeSearchPlaceholder', { defaultValue: 'Search or enter a custom email label...' })}
                  emptyMessage={t('contactEmailAddressesEditor.fields.customTypeEmpty', { defaultValue: 'No matching custom email labels.' })}
                  allowCustomValue={true}
                  customValueLabel={(nextValue) => t('contactEmailAddressesEditor.fields.customTypeUseValue', { value: nextValue, defaultValue: `Use "${nextValue}"` })}
                  disabled={disabled}
                  className="rounded-md"
                  dropdownMode="overlay"
                />
              </FormField>
            )}
          </div>
        </div>
      </Card>

      <div className="!mt-field space-y-field">
        {draftRows.map((row, index) => (
          <ContactAdditionalEmailRow
            key={getRowKey(row, index)}
            id={`${id}-additional`}
            index={index}
            row={row}
            customTypeSuggestions={customTypeSuggestions}
            disabled={disabled}
            addressError={fieldErrors.get(index)?.address}
            customLabelError={fieldErrors.get(index)?.customLabel}
            compact={compactAdditionalRows}
            isExpanded={!compactAdditionalRows || expandedRowKey === getRowKey(row, index)}
            canMoveUp={index > 0}
            canMoveDown={index < draftRows.length - 1}
            showReorderControls={draftRows.length > 1}
            onChange={(updates) => handleAdditionalRowChange(index, updates)}
            onBlur={() => handleAdditionalRowBlur(index)}
            onToggleExpanded={() => {
              const rowKey = getRowKey(row, index);
              setExpandedRowKey((previousExpandedRowKey) => previousExpandedRowKey === rowKey ? null : rowKey);
            }}
            onPromote={() => handlePromote(index)}
            onMoveUp={() => handleMove(index, -1)}
            onMoveDown={() => handleMove(index, 1)}
            onRemove={() => handleRemove(index)}
          />
        ))}

      </div>

      {!inForm && displayedErrors.length > 0 && (
        <Alert variant="destructive">
          <AlertDescription>
            <ul className="list-disc pl-5">
              {displayedErrors.map((errorMessage) => (
                <li key={errorMessage}>{errorMessage}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );

  if (!inForm) return editor;
  return (
    <FormField
      label={t('contactEmailAddressesEditor.title', { defaultValue: 'Email addresses' })}
      help={t('contactEmailAddressesEditor.description', { defaultValue: 'Add one or more email addresses and choose exactly one default.' })}
    >
      <FormFieldBoundary>{editor}</FormFieldBoundary>
    </FormField>
  );
};

export default ContactEmailAddressesEditor;
