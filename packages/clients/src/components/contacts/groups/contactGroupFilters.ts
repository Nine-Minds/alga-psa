import type { IContactGroup } from '@alga-psa/types';

export type ContactGroupStatusFilter = 'active' | 'inactive' | 'all';

/** Status + free-text filter shared by the sidebar and client-tab group lists. */
export function filterContactGroups(
  groups: IContactGroup[],
  { status, search }: { status: ContactGroupStatusFilter; search: string },
): IContactGroup[] {
  const term = search.trim().toLowerCase();
  return groups.filter((group) => {
    if (status === 'active' && group.is_inactive) return false;
    if (status === 'inactive' && !group.is_inactive) return false;
    if (!term) return true;
    return group.name.toLowerCase().includes(term)
      || (group.description ?? '').toLowerCase().includes(term)
      || (group.client_name ?? '').toLowerCase().includes(term);
  });
}
