/**
 * Shared embedded-image URL rewriting for persisted inbound-email bodies.
 *
 * Inbound raw MIME is parsed with `keepCidLinks` so `<img src="cid:...">`
 * survives into the block body. The attachments pipeline later persists those
 * inline images and reports `embeddedImageUrlMappings`; this module applies
 * those mappings to the stored bodies (`comments.note` and
 * `tickets.attributes.description`).
 *
 * The same helper serves the in-app path (which still has the original HTML)
 * and the durable artifact worker (which re-parses the staged MIME). It is
 * idempotent: applying it twice produces no change and never appends a second
 * image block. It also preserves human edits — content that no longer matches
 * what this pipeline wrote is only touched in place, and only while an
 * unresolved `cid:` that matches a mapping remains.
 */
import type { TenantDb } from '@alga-psa/db';

import { convertHtmlToBlockNote, convertMarkdownToBlocks } from '../../lib/utils/contentConversion';
import type { EmbeddedImageUrlMapping } from './processInboundEmailArtifacts';
import { withTenantAdminTransaction } from './tenantAdminTransaction';
import { ticketUpdateStamp } from '../../lib/tickets/ticketUpdateStamp';

// The string-only rewriting lives in a sibling that carries no BlockNote
// dependency, so read-time callers (route handlers) can import it directly.
// Re-exported here because the ingest pipeline uses both halves together.
import {
  normalizeEmbeddedContentId,
  rewriteEmbeddedImageSourcesInContent,
} from './embeddedImageSourceRewrite';

export { normalizeEmbeddedContentId, rewriteEmbeddedImageSourcesInContent };

/**
 * Append image blocks for mappings whose served URL is not already present.
 * Run after the `src` rewrite so a mapping resolved in place is not appended a
 * second time.
 */
export function preserveEmbeddedImageUrlBlocks(
  blocks: unknown[],
  embeddedMappings: EmbeddedImageUrlMapping[]
): unknown[] {
  if (!embeddedMappings.length) {
    return blocks;
  }

  const serializedBlocks = JSON.stringify(blocks);
  const missingMappings = embeddedMappings.filter((mapping) => (
    mapping.url && !serializedBlocks.includes(mapping.url)
  ));

  if (!missingMappings.length) {
    return blocks;
  }

  return [
    ...blocks,
    ...missingMappings.map((mapping) => ({
      type: 'image',
      props: {
        url: mapping.url,
        name: mapping.fileId || mapping.documentId || 'embedded-image',
        caption: '',
      },
    })),
  ];
}

/**
 * Append image blocks to a stored block body that holds no `cid:` reference to rewrite.
 *
 * The reply parser's safety net can reject its own HTML trim and hand back the text result
 * alone, so the comment was built from plain text and the customer's inline screenshot had no
 * `cid:` left anywhere in the stored body to resolve. Appending the served images keeps them
 * (alga-2026-0003353). Only ever applied to content this pipeline wrote, and idempotent: a
 * mapping whose URL is already present is not appended again.
 */
function appendEmbeddedImageBlocks(content: string, mappings: EmbeddedImageUrlMapping[]): string {
  try {
    const blocks = JSON.parse(content);
    if (!Array.isArray(blocks)) return content;
    const withImages = preserveEmbeddedImageUrlBlocks(blocks, mappings);
    return withImages === blocks ? content : JSON.stringify(withImages);
  } catch {
    return content;
  }
}

function blocksFallbackFromText(text: string) {
  return [
    {
      type: 'paragraph',
      content: [{ type: 'text', text, styles: {} }],
    },
  ];
}

export async function blocksFromEmailBody(params: {
  html?: string;
  text?: string;
}): Promise<unknown[]> {
  const html = params.html?.trim();
  const text = params.text?.trim();

  if (html) {
    try {
      const blocks = await convertHtmlToBlockNote(html, { flattenTables: true });
      return blocks.length ? blocks : blocksFallbackFromText(text ?? '');
    } catch {
      return blocksFallbackFromText(text ?? '');
    }
  }

  if (text) {
    try {
      const blocks = convertMarkdownToBlocks(text);
      return blocks.length ? blocks : blocksFallbackFromText(text);
    } catch {
      return blocksFallbackFromText(text);
    }
  }

  return blocksFallbackFromText('');
}

export type EmbeddedImageBodyTargetKind = 'comment' | 'ticket-description';

export interface EmbeddedImageBodyTarget {
  kind: EmbeddedImageBodyTargetKind;
  /** `comment_id` for comments, `ticket_id` for ticket descriptions. */
  id: string;
  /**
   * Content this pipeline originally persisted for the target, when known.
   * Used to distinguish pipeline-authored content (safe to replace wholesale)
   * from later human edits (rewritten in place only).
   */
  originalContent?: string;
}

export interface ApplyEmbeddedImageMappingsArgs {
  tenantId: string;
  html?: string;
  text?: string;
  mappings: EmbeddedImageUrlMapping[];
  targets: EmbeddedImageBodyTarget[];
}

function parseTicketAttributes(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

interface BodyAccessor {
  read: (db: TenantDb) => Promise<string | null>;
  write: (db: TenantDb, content: string, trx: any) => Promise<void>;
}

function commentAccessor(commentId: string): BodyAccessor {
  return {
    read: async (db: TenantDb) => {
      const row = await db.table('comments').where({ comment_id: commentId }).first('note');
      return row?.note ?? null;
    },
    write: async (db: TenantDb, content: string, _trx: any) => {
      await db.table('comments')
        .where({ comment_id: commentId })
        .update({ note: content, updated_at: new Date() });
    },
  };
}

function ticketDescriptionAccessor(ticketId: string): BodyAccessor {
  return {
    read: async (db: TenantDb) => {
      const row = await db.table('tickets').where({ ticket_id: ticketId }).first('attributes');
      if (!row) return null;
      const description = parseTicketAttributes(row.attributes).description;
      return typeof description === 'string' ? description : null;
    },
    write: async (db: TenantDb, content: string, trx: any) => {
      const row = await db.table('tickets').where({ ticket_id: ticketId }).first('attributes');
      if (!row) return;
      const attributes = parseTicketAttributes(row.attributes);
      attributes.description = content;
      await db.table('tickets')
        .where({ ticket_id: ticketId })
        .update({ attributes: JSON.stringify(attributes), ...ticketUpdateStamp(trx, null) });
    },
  };
}

/**
 * Apply persisted embedded-image mappings to stored bodies.
 *
 * A target is only rewritten when the stored body still equals the content
 * this pipeline wrote, or still contains an unresolved `cid:` that matches a
 * mapping. Edited content is patched in place; it is never replaced wholesale
 * and no second image block is appended once the served URL is present. A
 * pipeline-authored body stored without any HTML (the parser rejected its own
 * HTML trim, so the comment came from plain text) gets the images appended;
 * one stored from parsed HTML does not, because its unresolved mappings came
 * from the quoted thread rather than from the reply.
 * Best-effort: a failure on one target is logged and does not affect others or
 * the caller's disposition.
 */
export async function applyEmbeddedImageUrlMappingsToStoredBodies(
  args: ApplyEmbeddedImageMappingsArgs
): Promise<void> {
  const mappings = args.mappings ?? [];
  if (!mappings.length || !args.targets.length) {
    return;
  }

  let wholesaleContent: string | null = null;
  if (args.html) {
    const rewrittenHtml = rewriteEmbeddedImageSourcesInContent(args.html, mappings);
    if (rewrittenHtml !== args.html) {
      const rewrittenBlocks = preserveEmbeddedImageUrlBlocks(
        await blocksFromEmailBody({ html: rewrittenHtml, text: args.text }),
        mappings
      );
      wholesaleContent = JSON.stringify(rewrittenBlocks);
    }
  }

  for (const target of args.targets) {
    const accessor = target.kind === 'comment'
      ? commentAccessor(target.id)
      : ticketDescriptionAccessor(target.id);

    try {
      await withTenantAdminTransaction(args.tenantId, async (trx: any, db: TenantDb) => {
        const current = await accessor.read(db);
        if (!current) return;

        const pipelineAuthored = target.originalContent !== undefined
          && current === target.originalContent;

        let next: string;
        if (pipelineAuthored && wholesaleContent) {
          next = wholesaleContent;
        } else {
          next = rewriteEmbeddedImageSourcesInContent(current, mappings);
          if (pipelineAuthored && !args.html && next === current) {
            // The parse handed back no HTML at all (its safety net rejected its own trim), so
            // the body was stored from plain text and holds no `cid:` to resolve: the inline
            // images need appending. A body that *does* have parsed HTML was stored as the
            // parser rendered it, and anything unresolved there belongs to the quoted thread
            // the trim removed — appending it would file the agent's own image under the
            // customer's reply (alga-2026-0003353).
            next = appendEmbeddedImageBlocks(current, mappings);
          }
        }

        if (next === current) return;
        await accessor.write(db, next, trx);
      });
    } catch (error) {
      console.warn('inboundEmbeddedImageUrlRewrite: stored body rewrite failed (continuing)', {
        tenantId: args.tenantId,
        targetKind: target.kind,
        targetId: target.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
