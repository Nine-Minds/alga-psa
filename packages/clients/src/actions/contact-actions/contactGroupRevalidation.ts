import { revalidatePath } from 'next/cache';

/**
 * Pages that render contact groups. Kept outside the `'use server'` action
 * modules because Next only allows async exports there and this is not an
 * action callers should be able to invoke.
 */
export function revalidateGroupPaths(clientId?: string, groupId?: string): void {
  revalidatePath('/msp/contacts');
  revalidatePath('/msp/contacts/groups');
  revalidatePath('/msp/clients');
  if (clientId) revalidatePath(`/msp/clients/${clientId}`);
  if (groupId) revalidatePath(`/msp/contacts/groups/${groupId}`);
}
