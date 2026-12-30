import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { projectedPeopleForCaller, projectedUsers } from './seatPeople';

export interface MentionUser {
  user_id: string;
  username: string;
  display_name: string;
  email: string;
  avatar_url: string | null;
}

interface MentionUserRow {
  user_id: string;
  username: string | null;
  display_name: string;
  email: string;
}

const MENTION_LIMIT = 10;

/** The first `MENTION_LIMIT` candidates `accept` admits, asked in order so it stops early. */
async function accepted(users: MentionUser[], accept?: (userId: string) => Promise<boolean>): Promise<MentionUser[]> {
  if (!accept) return users;
  const kept: MentionUser[] = [];
  for (const user of users) {
    if (await accept(user.user_id)) kept.push(user);
    if (kept.length === MENTION_LIMIT) break;
  }
  return kept;
}

/**
 * The people `currentUser` may mention whose username or name matches `query`: active internal users
 * of the tenant, or the people projection for a seat technician. Returns at most ten. `accept`
 * narrows the candidates before that limit applies.
 */
export async function findMentionUsers(
  knex: Knex,
  tenant: string,
  currentUser: { user_id?: string; user_type?: string },
  query: string,
  accept?: (userId: string) => Promise<boolean>,
): Promise<MentionUser[]> {
  // A seat technician mentions the people projection (staff and technicians; a contact is not a mention
  // target), by name for MSP staff. `email` and `username` are empty for staff, never derived. Like every
  // other mention suggestion, no avatar is read here.
  const projected = await projectedPeopleForCaller(knex, tenant, currentUser, {
    search: query, kinds: ['msp_staff', 'client_technician'], ...(accept ? {} : { limit: MENTION_LIMIT }),
  });
  if (projected) {
    return accepted(projectedUsers(projected).map((person): MentionUser => ({
      user_id: person.userId,
      username: person.username ?? '',
      display_name: person.displayName,
      email: person.email ?? '',
      avatar_url: null,
    })), accept);
  }

  const searchPattern = `%${query.toLowerCase()}%`;

  let queryBuilder = tenantDb(knex, tenant)
    .table('users')
    .select(
      'user_id',
      'username',
      knex.raw("CONCAT(first_name, ' ', last_name) as display_name"),
      'email'
    )
    .andWhere('user_type', 'internal') // Only internal MSP users can be mentioned
    .andWhere('is_inactive', false); // Only active users

  // Add search filter if query is provided
  if (query && query.trim()) {
    queryBuilder = queryBuilder.andWhere(function() {
      this.whereRaw('LOWER(username) LIKE ?', [searchPattern])
        .orWhereRaw('LOWER(first_name) LIKE ?', [searchPattern])
        .orWhereRaw('LOWER(last_name) LIKE ?', [searchPattern])
        .orWhereRaw("LOWER(CONCAT(first_name, ' ', last_name)) LIKE ?", [searchPattern]);
    });
  }

  queryBuilder = queryBuilder.orderBy('first_name');
  if (!accept) queryBuilder = queryBuilder.limit(MENTION_LIMIT);
  const users = await queryBuilder as unknown as MentionUserRow[];

  return accepted(users.map(user => ({
    user_id: user.user_id,
    username: user.username || user.email.split('@')[0], // Fallback to email prefix if no username
    display_name: user.display_name,
    email: user.email,
    avatar_url: null // TODO: Add avatar support when implemented
  })), accept);
}
