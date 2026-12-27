import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function mentionUserId(value: unknown): string | undefined {
  const node = asRecord(value);
  if (node?.type !== 'mention') return undefined;
  const props = asRecord(node.props);
  const attrs = asRecord(node.attrs);
  const userId = props?.userId || attrs?.userId || attrs?.id;
  return typeof userId === 'string' && userId ? userId : undefined;
}

export function extractMentionUserIds(content: unknown): string[] {
  if (!content) return [];

  const userIds: string[] = [];
  let parsed: unknown;

  try {
    parsed = typeof content === 'string' ? JSON.parse(content) : content;
  } catch {
    // Legacy comments store plain text, not BlockNote JSON. Unparseable text is an
    // expected input with no mentions, so it returns quietly rather than logging per comment.
    return [];
  }

  const document = asRecord(parsed);
  const blocks = document?.type === 'doc' && Array.isArray(document.content)
    ? document.content
    : Array.isArray(parsed) ? parsed : [];

  function traverseBlocks(blockList: unknown[]): void {
    for (const value of blockList) {
      const block = asRecord(value);
      if (!block) continue;

      if (Array.isArray(block.content)) {
        for (const inlineContent of block.content) {
          const userId = mentionUserId(inlineContent);
          if (userId) userIds.push(userId);
        }
      }

      const userId = mentionUserId(block);
      if (userId) userIds.push(userId);

      if (Array.isArray(block.children)) {
        traverseBlocks(block.children);
      }
    }
  }

  traverseBlocks(blocks);

  return Array.from(new Set(userIds));
}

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
