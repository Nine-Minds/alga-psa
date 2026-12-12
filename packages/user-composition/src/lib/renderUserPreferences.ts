import { cache } from 'react';
import { createTenantKnex } from '@alga-psa/db';
import UserPreferences from '@alga-psa/db/models/userPreferences';

/**
 * One unfiltered preference read per (tenant, user) per request: the directory shell, the page bootstrap and
 * the theme seed ask for different keys but share this query. React cache() is scoped to the request,
 * never beyond it. Reads only — preference writes never go through here.
 */
export const loadAllUserPreferences = cache(async (tenant: string | null, userId: string) => {
  const { knex } = await createTenantKnex();
  return UserPreferences.getAllForUser(knex, userId);
});
