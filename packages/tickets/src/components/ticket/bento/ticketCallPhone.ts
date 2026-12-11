interface TicketCallPhoneContact {
  default_phone_number?: string | null;
  phone_numbers?: Array<{ phone_number?: string | null; is_default?: boolean }>;
}

/** Whose number the ticket ended up showing, so the label can say so. */
export type TicketCallPhoneSource = 'contact' | 'location' | 'client';

export interface TicketCallPhoneInput {
  contact?: TicketCallPhoneContact | null;
  locationPhone?: string | null;
  clientPhone?: string | null;
}

/**
 * Phone priority shared by the contact tile and Calls-and-emails action, with
 * whose number it is.
 *
 * The contact's own number comes first: a ticket that shows the client's
 * switchboard while its contact has a direct line sends the technician to the
 * wrong place, and an unlabelled number does not even say which happened.
 */
export function resolveTicketCallPhoneWithSource(
  input: TicketCallPhoneInput,
): { phone: string; source: TicketCallPhoneSource } | null {
  const contactPhone = input.contact?.default_phone_number
    || input.contact?.phone_numbers?.find((phoneNumber) => phoneNumber.is_default)?.phone_number
    || input.contact?.phone_numbers?.[0]?.phone_number;
  if (contactPhone) return { phone: contactPhone, source: 'contact' };
  if (input.locationPhone) return { phone: input.locationPhone, source: 'location' };
  if (input.clientPhone) return { phone: input.clientPhone, source: 'client' };
  return null;
}

export function resolveTicketCallPhone(input: TicketCallPhoneInput): string | null {
  return resolveTicketCallPhoneWithSource(input)?.phone ?? null;
}
