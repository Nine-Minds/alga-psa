'use server';

import { hasPermission, withAuth } from '@alga-psa/auth';
import { BOARD_POLICY_PERMISSION_RESOURCE } from '@alga-psa/auth/boardPolicy';
import { canConfigureEmailConversationReopen } from '../../../lib/conversations/boardReopenAvailability';

export const getEmailConversationReopenAvailability = withAuth(async (user, { tenant }) =>
  user.user_type === 'internal' &&
  (await hasPermission(user, BOARD_POLICY_PERMISSION_RESOURCE, 'create') ||
    await hasPermission(user, BOARD_POLICY_PERMISSION_RESOURCE, 'update')) &&
  await canConfigureEmailConversationReopen(tenant)
);
