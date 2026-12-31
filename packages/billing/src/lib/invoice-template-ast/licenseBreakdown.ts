import type { TemplateAst } from '@alga-psa/types';
import { decodeTemplatePathExpression } from './templateInterpolationFilters';

export const LICENSE_BREAKDOWN_COLLECTION_PATH = 'licenseBreakdown' as const;

const isLicenseBreakdownPath = (rawPath: string): boolean => {
  const { path } = decodeTemplatePathExpression(rawPath);
  const normalized = path.trim();
  return (
    normalized === LICENSE_BREAKDOWN_COLLECTION_PATH ||
    normalized.startsWith(`${LICENSE_BREAKDOWN_COLLECTION_PATH}.`)
  );
};

const templateMentionsLicenseBreakdown = (template: string): boolean => {
  const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(template)) !== null) {
    if (isLicenseBreakdownPath(match[1])) {
      return true;
    }
  }
  return false;
};

/**
 * Collect every binding ID declared in `ast.bindings` (or produced by
 * `ast.transforms`) that resolves to the `licenseBreakdown` collection.
 */
const collectLicenseBreakdownBindingIds = (ast: TemplateAst): Set<string> => {
  const ids = new Set<string>([LICENSE_BREAKDOWN_COLLECTION_PATH]);

  for (const [id, binding] of Object.entries(ast.bindings?.collections ?? {})) {
    if (typeof binding?.path === 'string' && isLicenseBreakdownPath(binding.path)) {
      ids.add(id);
    }
  }
  for (const [id, binding] of Object.entries(ast.bindings?.values ?? {})) {
    if (typeof binding?.path === 'string' && isLicenseBreakdownPath(binding.path)) {
      ids.add(id);
    }
  }

  if (
    ast.transforms &&
    ids.has(ast.transforms.sourceBindingId) &&
    typeof ast.transforms.outputBindingId === 'string' &&
    ast.transforms.outputBindingId.length > 0
  ) {
    ids.add(ast.transforms.outputBindingId);
  }

  return ids;
};

const walkLayout = (value: unknown, bindingIds: ReadonlySet<string>): boolean => {
  if (Array.isArray(value)) {
    return value.some((entry) => walkLayout(entry, bindingIds));
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const record = value as Record<string, unknown>;

  if (
    typeof record.bindingId === 'string' &&
    bindingIds.has(record.bindingId)
  ) {
    return true;
  }

  if (
    record.type === 'path' &&
    typeof record.path === 'string' &&
    isLicenseBreakdownPath(record.path)
  ) {
    return true;
  }

  if (
    record.type === 'template' &&
    typeof record.template === 'string' &&
    templateMentionsLicenseBreakdown(record.template)
  ) {
    return true;
  }

  return Object.values(record).some((child) => walkLayout(child, bindingIds));
};

/**
 * Whether the template's layout explicitly binds and renders the
 * `licenseBreakdown` collection (e.g., via a `dynamic-table`, `table`, or
 * direct binding reference).
 *
 * Used by PDF and preview renderers to avoid appending the default Licence
 * Breakdown appendix when a custom template already renders it inline.
 * Standard templates declare `licenseBreakdown` in their binding catalog but
 * do not reference it in `ast.layout`, so this returns `false` for them.
 */
export const templateBindsLicenseBreakdown = (
  ast: TemplateAst | null | undefined
): boolean => {
  if (!ast || !ast.layout) {
    return false;
  }
  const bindingIds = collectLicenseBreakdownBindingIds(ast);
  return walkLayout(ast.layout, bindingIds);
};
