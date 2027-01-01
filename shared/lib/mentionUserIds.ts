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

export function extractMentionUserIds(
  content: unknown, { includeNestedContent = false }: { includeNestedContent?: boolean } = {},
): string[] {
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

  // Publication admission checks every nested mention, including table cells and nested
  // ProseMirror nodes. Notification callers retain their existing recipient traversal.
  if (includeNestedContent) {
    const pending: unknown[] = [blocks];
    while (pending.length) {
      const value = pending.pop();
      const userId = mentionUserId(value);
      if (userId) userIds.push(userId);
      if (value !== null && typeof value === 'object') {
        for (const child of Object.values(value)) pending.push(child);
      }
    }
    return Array.from(new Set(userIds));
  }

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
