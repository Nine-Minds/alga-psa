import type { IContact, ITag } from '@alga-psa/types';
import type { ContactFilterStatus } from '../actions/queryActions';
import { contactMatchesPhoneDigits, phoneSearchDigits } from './contactSearchMatch';

export interface ContactListFilters {
  status: ContactFilterStatus;
  sortBy: string;
  sortDirection: 'asc' | 'desc';
  search?: string;
  tags?: string[];
  /** Contacts of any of these clients. */
  clientIds?: string[];
}

export interface ContactListQuery extends ContactListFilters {
  page: number;
  pageSize: number;
}

export interface ContactListPage {
  contacts: IContact[];
  tags: Record<string, ITag[]>;
  totalCount: number;
  page: number;
}

export function matchesContactListText(contact: IContact, search: string, digits = phoneSearchDigits(search)) {
  const text = search.toLowerCase();
  return Boolean(
    contact.full_name.toLowerCase().includes(text) ||
    contact.email?.toLowerCase().includes(text) ||
    contact.additional_email_addresses?.some((address) => address.email_address.toLowerCase().includes(text)) ||
    (contact.client_name && String(contact.client_name).toLowerCase().includes(text)) ||
    contact.notes?.toLowerCase().includes(text) ||
    (digits && contactMatchesPhoneDigits(contact, digits))
  );
}

export function groupContactTags(tags: ITag[]) {
  const byContact: Record<string, ITag[]> = {};
  for (const tag of tags) (byContact[tag.tagged_id] ??= []).push(tag);
  return byContact;
}
