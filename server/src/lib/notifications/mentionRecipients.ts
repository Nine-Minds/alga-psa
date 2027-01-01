import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export { extractMentionUserIds } from '@alga-psa/shared/lib/mentionUserIds';

/** The users mentioned by name, without `@everyone`: only they get a mention email. */
export function individualMentionIds(mentionedUserIds: readonly string[]): string[] {
  return mentionedUserIds.filter(id => id !== '@everyone');
}

export async function resolveEveryoneMention(
  db: Knex,
  tenantId: string,
  mentionedUserIds: string[],
): Promise<string[]> {
  const hasEveryone = mentionedUserIds.includes('@everyone');
  const regularIds = individualMentionIds(mentionedUserIds);

  if (hasEveryone) {
    const internalUsers = await tenantDb(db, tenantId).table('users')
      .select('user_id')
      .where({ user_type: 'internal', is_inactive: false });

    return Array.from(new Set([...regularIds, ...internalUsers.map(u => u.user_id)]));
  }

  return Array.from(new Set(regularIds));
}
