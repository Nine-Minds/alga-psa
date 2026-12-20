import type {
  EntraPartitionCriteria,
  NormalizedEntraPartitionCriteria,
} from './types';

export const EMPTY_NORMALIZED_PARTITION_CRITERIA: NormalizedEntraPartitionCriteria = {
  version: 1,
  groupIds: [],
  mailDomains: [],
  upnSuffixes: [],
  departments: [],
  companyNames: [],
};

/**
 * Locale-independent code-unit string comparator for deterministic canonical ordering.
 */
export function compareCanonical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Normalizes a stable Entra identifier (group ID or object ID) by trimming and
 * case-folding for GUID comparison stability.
 */
export function normalizeEntraId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Normalizes an exact textual attribute (`department`, `companyName`) by trimming
 * and case-folding. Blank or missing values return `null`.
 */
export function normalizeExactText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Extracts the exact whole domain from a `local@domain` email or UPN value after
 * trimming and case-folding.
 *
 * Requires strictly one `@`, non-empty local and domain parts, no internal
 * whitespace, and no leading/trailing/consecutive dots in the domain.
 */
export function extractExactDomain(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) {
    return null;
  }

  const parts = trimmed.split('@');
  if (parts.length !== 2) {
    return null;
  }

  const [localPart, domainPart] = parts;
  if (!localPart || !domainPart) {
    return null;
  }

  if (
    domainPart.startsWith('.') ||
    domainPart.endsWith('.') ||
    domainPart.includes('..')
  ) {
    return null;
  }

  return domainPart;
}

function normalizeCanonicalList(values: readonly string[] | undefined): readonly string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  for (const raw of values) {
    const normalized = normalizeExactText(raw);
    if (normalized !== null) {
      unique.add(normalized);
    }
  }
  return [...unique].sort(compareCanonical);
}

/**
 * Normalizes and canonicalizes versioned partition criteria into sorted,
 * deduplicated selector lists. Throws on unsupported criteria versions.
 */
export function normalizePartitionCriteria(
  criteria: EntraPartitionCriteria | null | undefined
): NormalizedEntraPartitionCriteria {
  if (criteria == null) {
    return EMPTY_NORMALIZED_PARTITION_CRITERIA;
  }

  if (criteria.version !== 1) {
    throw new Error(
      `Unsupported Entra partition criteria version: ${String((criteria as { version?: unknown }).version)}`
    );
  }

  return {
    version: 1,
    groupIds: normalizeCanonicalList(criteria.groupIds),
    mailDomains: normalizeCanonicalList(criteria.mailDomains),
    upnSuffixes: normalizeCanonicalList(criteria.upnSuffixes),
    departments: normalizeCanonicalList(criteria.departments),
    companyNames: normalizeCanonicalList(criteria.companyNames),
  };
}

/**
 * Returns true when no partition selectors are configured after normalization.
 */
export function isPartitionCriteriaEmpty(criteria: NormalizedEntraPartitionCriteria): boolean {
  return (
    criteria.groupIds.length === 0 &&
    criteria.mailDomains.length === 0 &&
    criteria.upnSuffixes.length === 0 &&
    criteria.departments.length === 0 &&
    criteria.companyNames.length === 0
  );
}
