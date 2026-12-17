import {
  getFalseSampleConditions,
  getFlatTemplateExampleData,
} from "./templateVariables";

/** Get registry-backed sample data for a system email template. */
export function getTemplateSampleData(
  templateName: string,
): Record<string, string> {
  return getFlatTemplateExampleData(templateName);
}

/**
 * Extract placeholders as a defensive fallback for tenant-authored additions
 * that have not yet been added to the system template registry.
 */
export function extractVariablesFromTemplate(
  content: string,
): Record<string, string> {
  const variables: Record<string, string> = {};
  const regex = /\{{2,3}([^{}]+)\}{2,3}/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(content)) !== null) {
    const variableName = match[1].trim();
    if (
      variableName.startsWith("#") ||
      variableName.startsWith("/") ||
      variableName === "else" ||
      variableName.startsWith("else ") ||
      variableName.startsWith("this.")
    ) {
      continue;
    }
    if (!variables[variableName])
      variables[variableName] = formatVariableAsSample(variableName);
  }

  return variables;
}

function formatVariableAsSample(variableName: string): string {
  return variableName
    .split(".")
    .flatMap((part) => part.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[_\s]+/))
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

export function getSampleDataForPreview(
  templateName: string,
  htmlContent: string,
  subject?: string,
): Record<string, string> {
  const extracted = extractVariablesFromTemplate(
    `${subject ?? ""} ${htmlContent}`,
  );
  return { ...extracted, ...getTemplateSampleData(templateName) };
}

const FIRST_ITEM_GUARD = /\{\{#unless\s+@first\s*\}\}([\s\S]*?)\{\{\/unless\}\}/g;

/**
 * The rows a preview draws for an {{#each}} block.
 *
 * Most array examples stand for one illustrative row, which is all a preview
 * wants: a ticket's asset table says everything it has to say with a single
 * line, and the per-field `path[].field` examples are what the editor's
 * variable list shows. A rating row is the exception, because it *is* its
 * scale: a five-point survey is five tiles, and drawing one tile would show an
 * email no recipient ever receives. So an example that spells out several rows
 * as a JSON array of objects is drawn in full, and everything else keeps the
 * single-row path-qualifying pass unchanged.
 */
function parseSampleRows(example: string | undefined): Array<Record<string, string>> | null {
  if (!example || !example.trimStart().startsWith('[')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(example);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length < 2) return null;
  if (!parsed.every((row) => !!row && typeof row === 'object' && !Array.isArray(row))) return null;
  return parsed.map((row) =>
    Object.fromEntries(
      Object.entries(row as Record<string, unknown>).map(([key, value]) => [key, String(value)]),
    ),
  );
}

/** One pass of an {{#each}} body: its own row's values, or the qualified sample paths. */
function expandEachItem(
  path: string,
  blockContent: string,
  data: Record<string, string>,
  options: { first: boolean; row?: Record<string, string> },
): string {
  return blockContent
    .replace(FIRST_ITEM_GUARD, (_match, guarded: string) => (options.first ? '' : guarded))
    .replace(
      /(\{{2,3})((?:#if|#unless|else\s+if)\s+)?(this\.)?([^\s{}]+)\s*(\}{2,3})/g,
      (inner, open: string, ifTag: string | undefined, thisPrefix: string | undefined, key: string, close: string) => {
        if (!ifTag && !thisPrefix && (key === 'else' || /^[#/@]/.test(key))) return inner;
        // A row answers for its own fields; a condition keeps the qualified
        // path, which is what gates the conditional pass that follows.
        if (!ifTag && options.row && Object.hasOwn(options.row, key)) return options.row[key];
        const samplePath = [`${path}[].${key}`, `${path}.${key}`].find(
          (candidate) => Object.hasOwn(data, candidate),
        );
        if (!samplePath && !thisPrefix) return inner;
        return `${open}${ifTag ?? ''}${samplePath ?? `${path}.${key}`}${close}`;
      },
    );
}

/**
 * Expand {{#each path}}...{{/each}} blocks for previews and test emails,
 * qualifying item references against the block's path when sample data exists.
 * One level only: a row of a row is not expanded.
 */
export function expandEachBlocksForPreview(
  content: string,
  data: Record<string, string>,
): string {
  return content
    .replace(
      /\{\{#each\s+([^{}\s]+)\s*\}\}([\s\S]*?)\{\{\/each\}\}/g,
      (_match, path: string, blockContent: string) => {
        const rows = parseSampleRows(data[path]);
        if (!rows) return expandEachItem(path, blockContent, data, { first: true });
        return rows
          .map((row, index) => expandEachItem(path, blockContent, data, { first: index === 0, row }))
          .join('');
      },
    )
    // Nothing is iterating outside an each block, so a stray guard is the first item's.
    .replace(FIRST_ITEM_GUARD, '');
}

/**
 * The condition predicate for a preview that branches on a flag.
 *
 * Handlebars tests the value, so a boolean the registry documents as `false`
 * belongs in the else branch: the survey email's compact ten-point rating row
 * is a different layout from its three/five-point row, and a preview that
 * always takes the first branch shows a row no five-point tenant will ever
 * receive. Pass `sampleData` where only fillable blocks may appear (test mail);
 * leave it out where every optional block should be on show (the editor).
 */
export function previewConditionPredicate(
  templateName: string,
  sampleData?: Record<string, string>,
): (condition: string) => boolean {
  const falseConditions = getFalseSampleConditions(templateName);
  return (condition) => {
    if (falseConditions.has(condition)) return false;
    return sampleData ? Object.hasOwn(sampleData, condition) : true;
  };
}

/**
 * Expand innermost conditionals first so nested preview blocks keep their surrounding content.
 *
 * `isSet` answers `{{#unless}}`. It is separate from `show` because the editor shows every optional
 * block: inverting `show` there would hide each unless block instead.
 */
export function expandIfBlocksForPreview(
  content: string,
  show: (condition: string) => boolean = () => true,
  isSet: (condition: string) => boolean = () => false,
): string {
  const innermostBlock = /\{\{#(if|unless)\s+([^{}]+)\}\}((?:(?!\{\{#(?:if|unless)\s|\{\{\/(?:if|unless)\}\})[\s\S])*)\{\{\/\1\}\}/g;
  let result = content;
  while (innermostBlock.test(result)) {
    innermostBlock.lastIndex = 0;
    result = result.replace(innermostBlock, (_match, helper: string, condition: string, blockContent: string) => {
      const branches = blockContent.split(/\{\{else(?:\s+if\s+([^}]+?))?\s*\}\}/);
      const path = condition.trim();
      if (helper === 'unless' ? !isSet(path) : show(path)) return branches[0];
      for (let index = 1; index < branches.length; index += 2) {
        const nextCondition = branches[index];
        if (nextCondition === undefined || show(nextCondition.trim())) return branches[index + 1] ?? '';
      }
      return '';
    });
  }
  return result;
}

/** Render a single sample row and substitute registry values for preview or test mail. */
export function replaceTemplateSampleVariables(
  content: string,
  data: Record<string, string>,
  show: (condition: string) => boolean = () => true,
): string {
  const isSet = (condition: string) =>
    Object.hasOwn(data, condition) && !['', 'false', '0'].includes(data[condition]);
  const expanded = expandIfBlocksForPreview(expandEachBlocksForPreview(content, data), show, isSet);
  return expanded.replace(/\{{2,3}([^{}]+)\}{2,3}/g, (match, key: string) => {
    const trimmedKey = key.trim();
    return Object.hasOwn(data, trimmedKey) ? data[trimmedKey] : match;
  });
}
