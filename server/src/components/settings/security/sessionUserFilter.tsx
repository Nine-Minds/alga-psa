'use client';

import type { IUserWithRoles } from '@alga-psa/types';
import { customFilter } from '@alga-psa/ui/components/ListFilters';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { textParam } from '@alga-psa/ui/lib/listAddress';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';

/** One user of any type, also an inactive one that still holds a session. */
export const sessionUserFilter = ({ name, allUsers, users }: { name: string; allUsers: string; users: IUserWithRoles[] }) => customFilter({
  ...textParam,
  key: 'user',
  name,
  defaultValue: '',
  valueText: (value: string) => {
    const user = users.find((candidate) => candidate.user_id === value);
    return user ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() || user.email : '…';
  },
  // The name of a user can have any length: room for a usual one, with the avatar.
  texts: [name, '00000000000000000000'],
  render: ({ id, value, onChange }) => (
    <UserPicker
      id={id}
      value={value}
      onValueChange={onChange}
      users={users}
      getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
      userTypeFilter={null}
      labelStyle="none"
      buttonWidth="full"
      placeholder={name}
      unassignedLabel={allUsers}
    />
  ),
});
