'use server';

import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { findMentionUsers, type MentionUser as FoundMentionUser } from '../lib/mentionUsers';

export type MentionUser = FoundMentionUser;

/**
 * Search for users to mention in comments
 * Returns users matching the query by username, first name, or last name
 * Only returns active internal users from the same tenant
 */
export const searchUsersForMentions = withAuth(async (
  currentUser,
  { tenant },
  query: string = ''
): Promise<MentionUser[]> => {
  const { knex } = await createTenantKnex();

  try {
    return await findMentionUsers(knex, tenant, currentUser, query);
  } catch (error) {
    console.error('[searchUsersForMentions] Error:', error);
    throw error;
  }
});
