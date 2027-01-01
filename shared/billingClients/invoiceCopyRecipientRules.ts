/**
 * The pure half of invoice copy recipients: limits, shapes and Cc assembly, with no database
 * import so the settings and send-dialog components can share it with the server.
 */

import { isValidEmail } from '@alga-psa/core';

/** Stored copy recipients per list: one list for the client, one per billing profile. */
export const INVOICE_COPY_RECIPIENT_LIMIT = 10;
/** One-off addresses a sender may add to one invoice for one send. */
export const INVOICE_COPY_ONE_OFF_LIMIT = 5;

export type InvoiceCopySkipReason =
  | 'inactive_contact'
  | 'invalid_email'
  | 'contact_not_on_client'
  | 'address_removed'
  | 'same_as_to'
  | 'duplicate';

/** Where the list in force came from; 'profile_none' is a profile that asks for no copies. */
export type InvoiceCopySource = 'client' | 'profile' | 'profile_none';

export interface InvoiceCopy {
  recipientId: string;
  kind: 'contact' | 'address';
  contactNameId: string | null;
  name: string | null;
  /** The address the copy goes to now; null when there is none to send to. */
  email: string | null;
  status: 'send' | 'skipped';
  skipReason?: InvoiceCopySkipReason;
}

export interface ResolvedInvoiceCopies {
  source: InvoiceCopySource;
  copies: InvoiceCopy[];
}

/** One row of a list being saved: a contact (optionally at one of their additional addresses) or a plain address. */
export interface InvoiceCopyRecipientInput {
  contact_name_id?: string | null;
  /** One of the contact's additional addresses; empty means the primary email. */
  contact_email_address?: string | null;
  email?: string | null;
  name?: string | null;
}

/** What a sender changed for one invoice of one send. Never stored. */
export interface InvoiceCopyOverrides {
  excludeRecipientIds?: string[];
  extra?: Array<{ email: string; name?: string }>;
}

export type InvoiceCopyRecipientErrorCode =
  | 'client_not_found'
  | 'profile_not_on_client'
  | 'limit_exceeded'
  | 'invalid_recipient'
  | 'invalid_email'
  | 'contact_not_on_client'
  | 'address_not_on_contact'
  | 'duplicate'
  | 'no_copies_with_recipients';

export class InvoiceCopyRecipientError extends Error {
  constructor(
    public readonly code: InvoiceCopyRecipientErrorCode,
    message: string,
    public readonly params: Record<string, string | number> = {},
  ) {
    super(message);
    this.name = 'InvoiceCopyRecipientError';
  }
}

export const normalizeCopyAddress = (email: string | null | undefined): string =>
  (email ?? '').trim().toLowerCase();

export interface InvoiceCopyGroupMember {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  is_inactive: boolean;
}

export type InvoiceCopyGroupFill = { alreadyListed: number; leftOut: number } & (
  | { fits: true; add: InvoiceCopyGroupMember[] }
  | { fits: false; wouldAdd: number; free: number }
);

/**
 * What copying a contact group into a list adds: each member once, at their primary email. Addresses
 * are compared as well as contacts, because a save refuses the same address twice. All or nothing: a
 * group that does not fit adds nobody.
 */
export function planInvoiceCopyGroupFill(
  listed: ReadonlyArray<{ contactNameId: string | null; email: string | null }>,
  members: readonly InvoiceCopyGroupMember[],
): InvoiceCopyGroupFill {
  const contacts = new Set(listed.map((row) => row.contactNameId));
  const addresses = new Set(listed.map((row) => normalizeCopyAddress(row.email)));
  const add: InvoiceCopyGroupMember[] = [];
  let alreadyListed = 0;
  let leftOut = 0;

  for (const member of members) {
    const address = normalizeCopyAddress(member.email);
    if (contacts.has(member.contact_name_id)) alreadyListed += 1;
    else if (member.is_inactive || !isValidEmail(member.email)) leftOut += 1;
    else if (addresses.has(address)) alreadyListed += 1;
    else {
      addresses.add(address);
      add.push(member);
    }
  }

  const free = Math.max(0, INVOICE_COPY_RECIPIENT_LIMIT - listed.length);
  return add.length > free
    ? { fits: false, wouldAdd: add.length, free, alreadyListed, leftOut }
    : { fits: true, add, alreadyListed, leftOut };
}

/**
 * The Cc of one message: the copies that can be sent, minus the ones the sender dropped, plus the
 * one-off addresses, never repeating an address or the To recipient.
 */
export function buildInvoiceCc(
  copies: readonly InvoiceCopy[],
  overrides: InvoiceCopyOverrides | undefined,
  toEmail: string,
): Array<{ email: string; name?: string }> {
  const excluded = new Set(overrides?.excludeRecipientIds ?? []);
  const seen = new Set([normalizeCopyAddress(toEmail)]);
  const cc: Array<{ email: string; name?: string }> = [];

  const add = (email: string | null, name: string | null | undefined) => {
    const key = normalizeCopyAddress(email);
    if (!key || seen.has(key)) return;
    seen.add(key);
    cc.push({ email: (email as string).trim(), ...(name?.trim() ? { name: name.trim() } : {}) });
  };

  for (const copy of copies) {
    if (copy.status === 'send' && !excluded.has(copy.recipientId)) add(copy.email, copy.name);
  }
  for (const extra of (overrides?.extra ?? []).slice(0, INVOICE_COPY_ONE_OFF_LIMIT)) {
    add(extra.email, extra.name);
  }
  return cc;
}
