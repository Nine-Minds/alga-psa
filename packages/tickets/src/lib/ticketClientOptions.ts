import type { IClient, IDisplayTag } from '@alga-psa/types';
import { isClientQuickViewFieldHidden } from '@alga-psa/authorization/clientFieldRedaction';

export interface TicketClientOptionCandidate {
  allowed: boolean;
  redactedFields: string[];
  client_id: string;
  client_name: string;
  client_type: IClient['client_type'];
  is_inactive: boolean;
  logoUrl: string | null;
  displayTags: IDisplayTag[];
}

/** Final response boundary for ticket client picker rows; never spread database or hydration rows. */
export function projectTicketClientOption(candidate: TicketClientOptionCandidate): IClient | null {
  if (!candidate.allowed || isClientQuickViewFieldHidden(candidate.redactedFields, 'client_id')) return null;
  return {
    client_id: candidate.client_id,
    client_name: isClientQuickViewFieldHidden(candidate.redactedFields, 'client_name') ? null : candidate.client_name,
    client_type: isClientQuickViewFieldHidden(candidate.redactedFields, 'client_type') ? null : candidate.client_type,
    is_inactive: isClientQuickViewFieldHidden(candidate.redactedFields, 'is_inactive') ? false : candidate.is_inactive,
    logoUrl: isClientQuickViewFieldHidden(candidate.redactedFields, 'logoUrl') ? null : candidate.logoUrl,
    displayTags: isClientQuickViewFieldHidden(candidate.redactedFields, 'client_name') ? [] : candidate.displayTags,
  } as IClient;
}
