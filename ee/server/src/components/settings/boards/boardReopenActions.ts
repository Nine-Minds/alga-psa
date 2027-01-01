'use server';

import { withAuth } from '@alga-psa/auth';
import { canConfigureEmailConversationReopen } from '../../../lib/conversations/boardReopenAvailability';

export const getEmailConversationReopenAvailability = withAuth(async (user, { tenant }) =>
  user.user_type === 'internal' && await canConfigureEmailConversationReopen(tenant)
);
