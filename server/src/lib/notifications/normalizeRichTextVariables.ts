import logger from '@alga-psa/core/logger';
import { normalizeEmailHtml } from '@alga-psa/shared/lib/email/normalizeEmailHtml';

/** `{{{ticket.descriptionHtml}}}` / `{{& comment.html}}`: unescaped substitutions of a full context path. */
const RICH_TEXT_SUBSTITUTION = /\{\{(?:\{\s*|&\s*)([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)\s*\}?\}\}/g;

export function richTextVariablePaths(templateContent: string): string[] {
  return [...new Set([...templateContent.matchAll(RICH_TEXT_SUBSTITUTION)].map((match) => match[1]))];
}

function readPath(context: Record<string, unknown>, path: string[]): unknown {
  let node: unknown = context;
  for (const key of path) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

function writePath(context: Record<string, unknown>, path: string[], value: string): Record<string, unknown> {
  const [head, ...rest] = path;
  if (rest.length === 0) return { ...context, [head]: value };
  return { ...context, [head]: writePath(context[head] as Record<string, unknown>, rest, value) };
}

/**
 * Make every rich-text variable a template substitutes unescaped email-safe.
 *
 * A value inserted with `{{{ }}}` is markup. Wherever it came from (a ticket
 * description, a comment, a project description, a tenant-written template),
 * it must not be able to widen the 600px card, so it goes through
 * `normalizeEmailHtml` (sanitiser first, then the layout rules) before the
 * template renders. Only strings that contain markup are touched. A value that
 * fails to normalise is left as the caller prepared it: the email still sends.
 *
 * Returns a copy of `context`; the argument is never mutated.
 */
export async function normalizeRichTextVariables(
  templateContent: string,
  context: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let result = context;
  for (const variable of richTextVariablePaths(templateContent)) {
    const path = variable.split('.');
    const value = readPath(result, path);
    if (typeof value !== 'string' || !value.includes('<')) continue;
    try {
      result = writePath(result, path, await normalizeEmailHtml(value));
    } catch (error) {
      logger.warn('[SendEventEmail] Could not normalise a rich-text variable; sending it as prepared', {
        variable,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
