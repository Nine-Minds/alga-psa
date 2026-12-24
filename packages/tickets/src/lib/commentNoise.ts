import type { PartialBlock } from '@blocknote/core';
import type { IComment } from '@alga-psa/types';
import { hasAuthoredEditorContent, hasMeaningfulDescendants } from '@alga-psa/ui/editor/hasEditorContent';
import { isPrefilledRichComment, markPrefilledRichComment } from './ticketRichText';

// Hides inbound-email comments whose body is empty or contains only a reply
// token marker. The token data still lives in the saved comment row so email
// threading (token + In-Reply-To/References fallback) stays intact; this just
// suppresses the noise in the conversation/timeline views.
const REPLY_TOKEN_ONLY_REGEX = /^\s*\[ALGA-REPLY-TOKEN [^\]]+\]\s*$/;

// Mirrors TextEditor's MEDIA_BLOCK_TYPES: blocks that carry content in props
// rather than in text nodes, so a textless comment can still be real content.
const MEDIA_BLOCK_TYPES = new Set(['image', 'video', 'audio', 'file']);

function collectBlockNoteText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) {
    let out = '';
    for (const item of node) out += collectBlockNoteText(item);
    return out;
  }
  if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (obj.type === 'text' && typeof obj.text === 'string') {
      return obj.text;
    }
    if (Array.isArray(obj.content)) {
      return collectBlockNoteText(obj.content);
    }
  }
  return '';
}

function hasMediaBlock(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasMediaBlock);
  if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (typeof obj.type === 'string' && MEDIA_BLOCK_TYPES.has(obj.type)) {
      const props = obj.props as Record<string, unknown> | undefined;
      if (props?.url || props?.name) return true;
    }
    if (hasMediaBlock(obj.content)) return true;
    if (hasMediaBlock(obj.children)) return true;
  }
  return false;
}

/** Opt in to the rich reader when the legacy list or trailing-block trim would lose authored content. */
export function preservePrefilledComment(blocks: PartialBlock[]): PartialBlock[] {
  if (blocks.some(hasMeaningfulDescendants) || (!collectBlockNoteText(blocks).trim() && !hasMediaBlock(blocks))) {
    return markPrefilledRichComment(blocks);
  }
  return blocks;
}

export function isHiddenNoiseComment(comment: IComment): boolean {
  const note = comment.note;
  if (!note) return true;
  let blocks: unknown;
  try {
    blocks = JSON.parse(note);
  } catch {
    return note.trim() === '' || REPLY_TOKEN_ONLY_REGEX.test(note);
  }

  const text = collectBlockNoteText(blocks).trim();
  // Token-only inbound email stays hidden even when the mail carried images,
  // so signature logos and tracking pixels don't resurrect the noise.
  if (REPLY_TOKEN_ONLY_REGEX.test(text)) return true;
  if (isPrefilledRichComment(blocks)) return !hasAuthoredEditorContent(blocks);
  if (text !== '') return false;
  // Textless is only noise when there is nothing to look at either: a pasted
  // screenshot with no caption is a real comment.
  return !hasMediaBlock(blocks);
}

/** Drops noise comments, keeping any that have descendants so children don't orphan. */
export function filterHiddenNoiseComments(comments: IComment[]): IComment[] {
  const parentIds = new Set<string>();
  for (const comment of comments) {
    if (comment.parent_comment_id) {
      parentIds.add(comment.parent_comment_id);
    }
  }
  return comments.filter((comment) => {
    if (!isHiddenNoiseComment(comment)) return true;
    return comment.comment_id ? parentIds.has(comment.comment_id) : true;
  });
}
