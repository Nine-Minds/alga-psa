import type { PickerClientWithDisplayTags } from '@alga-psa/shared/ticketClients/clientPicker';
import { isClientQuickViewFieldHidden } from '@alga-psa/authorization/clientFieldRedaction';

interface TicketClientOptionCandidate extends PickerClientWithDisplayTags {
  allowed: boolean;
  redactedFields: string[];
}

/** Final response boundary for ticket client picker rows; never spread database or hydration rows. */
export function projectTicketClientOption(candidate: TicketClientOptionCandidate): PickerClientWithDisplayTags | null {
  if (!candidate.allowed || !candidate.client_name?.trim()
    || isClientQuickViewFieldHidden(candidate.redactedFields, 'client_id')
    || isClientQuickViewFieldHidden(candidate.redactedFields, 'client_name')) return null;
  return {
    client_id: candidate.client_id,
    client_name: candidate.client_name,
    client_type: isClientQuickViewFieldHidden(candidate.redactedFields, 'client_type') ? null : candidate.client_type,
    is_inactive: isClientQuickViewFieldHidden(candidate.redactedFields, 'is_inactive') ? false : candidate.is_inactive,
    logoUrl: isClientQuickViewFieldHidden(candidate.redactedFields, 'logoUrl') ? null : candidate.logoUrl,
    lifecycle_status: isClientQuickViewFieldHidden(candidate.redactedFields, 'lifecycle_status') ? null : candidate.lifecycle_status,
    default_currency_code: isClientQuickViewFieldHidden(candidate.redactedFields, 'default_currency_code') ? null : candidate.default_currency_code,
    displayTags: candidate.displayTags,
  };
}
