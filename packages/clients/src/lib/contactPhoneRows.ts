import { isUnchangedFromStored, normalizePhone } from '@alga-psa/validation';

export type ContactPhoneRow = { contact_phone_number_id?: string; phone_number?: string | null; extension?: string | null };

export interface ContactPhoneRowProblem {
  /** Under `msp/contacts:errors.contact`. */
  key: 'phoneExtensionInvalid' | 'phoneNumberInvalid' | 'phoneCountryRequired';
  /** 1-based position of the row. */
  index: number;
}

/**
 * Structural check for the phone rows a contact carries, each in its own column pair. Valid rows are
 * normalized in place. A stored row resubmitted unchanged is grandfathered, same rule as the scalar fields.
 */
export function normalizeContactPhoneRows(
  rows: ContactPhoneRow[] | undefined,
  existingRows?: ContactPhoneRow[],
): ContactPhoneRowProblem | null {
  for (const [index, row] of (rows ?? []).entries()) {
    const stored = row.contact_phone_number_id
      ? existingRows?.find((candidate) => candidate.contact_phone_number_id === row.contact_phone_number_id)
      : undefined;
    if (
      stored &&
      isUnchangedFromStored(row.phone_number, stored.phone_number) &&
      isUnchangedFromStored(row.extension, stored.extension)
    ) {
      continue;
    }

    const normalized = normalizePhone(row.phone_number, { extension: row.extension });
    if (normalized.error) {
      return { key: normalized.error === 'extensionInvalid' ? 'phoneExtensionInvalid' : 'phoneNumberInvalid', index: index + 1 };
    }
    if (normalized.value && !row.phone_number?.trim().startsWith('+')) {
      return { key: 'phoneCountryRequired', index: index + 1 };
    }
    row.phone_number = normalized.value;
    if (normalized.extension) {
      row.extension = normalized.extension;
    }
  }
  return null;
}

/** One bare number as the contact's default work phone. */
export function buildDefaultPhoneNumbers(phoneNumber?: string | null) {
  const trimmedPhoneNumber = phoneNumber?.trim();
  if (!trimmedPhoneNumber) {
    return [];
  }

  return [{
    phone_number: trimmedPhoneNumber,
    canonical_type: 'work' as const,
    is_default: true,
    display_order: 0,
  }];
}
