import type { TemplateAst, TemplateDynamicTableNode } from '@alga-psa/types';
import { decodeTemplatePathExpression } from './templateInterpolationFilters';

import { resolveInvoiceTemplateBindingAlias } from './bindingAliases';

export const BUNDLE_COMPONENT_AMOUNT_FIELDS = ['allocated_amount', 'rate'] as const;
export type BundleComponentAmountField = typeof BUNDLE_COMPONENT_AMOUNT_FIELDS[number];

function componentAmountField(path: string, itemBinding: string | null): BundleComponentAmountField | undefined {
  const decoded = decodeTemplatePathExpression(path).path;
  const local = itemBinding && decoded.startsWith(`${itemBinding}.`)
    ? decoded.slice(itemBinding.length + 1)
    : decoded;
  const field = /(?:^|\.)components\.(?:\d+\.)?(unitPrice|total)$/.exec(decoded)?.[1] ??
    (itemBinding && (local === 'total' || local === 'unitPrice') ? local : undefined);
  return field === 'total' ? 'allocated_amount' : field === 'unitPrice' ? 'rate' : undefined;
}

export function templateComponentAmountFields(ast: TemplateAst | null | undefined): BundleComponentAmountField[] {
  const fields = new Set<BundleComponentAmountField>();
  const add = (path: string, itemBinding: string | null) => {
    const field = componentAmountField(path, itemBinding);
    if (field) fields.add(field);
  };
  const addNamedBinding = (bindingId: unknown) => {
    const values = ast?.bindings?.values;
    if (typeof bindingId !== 'string' || !values || !Object.hasOwn(values, bindingId)) return;
    const binding = values[bindingId];
    if (binding) add(resolveInvoiceTemplateBindingAlias(binding.path), null);
  };
  const walk = (value: unknown, itemBinding: string | null): void => {
    if (Array.isArray(value)) {
      value.forEach((entry) => walk(entry, itemBinding));
      return;
    }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (record.type === 'path' && typeof record.path === 'string') add(record.path, itemBinding);
    if (record.type === 'binding') addNamedBinding(record.bindingId);
    if (record.type === 'field') {
      const binding = record.binding as { bindingId?: unknown } | undefined;
      addNamedBinding(binding?.bindingId);
    }
    if (record.type === 'template' && typeof record.template === 'string') {
      const args = record.args as Record<string, unknown> | undefined;
      for (const [, path] of record.template.matchAll(/\{\{([a-zA-Z0-9_.-]+)\}\}/g)) {
        if (args && Object.hasOwn(args, path)) walk(args[path], itemBinding);
        else add(path, itemBinding);
      }
      return;
    }
    if (record.type === 'dynamic-table') {
      const { childRows, columns } = record as unknown as TemplateDynamicTableNode;
      if (childRows?.cells && Array.isArray(columns)) {
        for (const { id } of columns) {
          if (Object.hasOwn(childRows.cells, id)) walk(childRows.cells[id], childRows.itemBinding);
        }
      }
    }
    for (const [key, child] of Object.entries(record)) {
      if (key !== 'childRows') walk(child, itemBinding);
    }
  };
  walk(ast?.layout, null);
  return BUNDLE_COMPONENT_AMOUNT_FIELDS.filter((field) => fields.has(field));
}

const hasChildRows = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(hasChildRows);
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.type === 'dynamic-table' && typeof record.childRows === 'object' && record.childRows !== null) return true;
  return Object.values(record).some(hasChildRows);
};

/** Whether any table in the AST renders bundle component rows. */
export const templateHasComponentRows = (ast: TemplateAst | null | undefined): boolean =>
  ast ? hasChildRows(ast.layout) : false;

export interface BundleLoadDecision {
  includeBundlePresentation: boolean;
  bundleComponentAmountFields: readonly BundleComponentAmountField[];
}

/**
 * The single price-leak gate for what a viewer's invoice data may carry.
 * MSP users always get everything; for clients the resolved template decides,
 * and an unknown template (null) fails closed: no component data at all.
 */
export const decideBundleLoad = (
  viewer: 'msp' | 'client',
  ast: TemplateAst | null | undefined,
): BundleLoadDecision => {
  if (viewer === 'msp') {
    return { includeBundlePresentation: true, bundleComponentAmountFields: BUNDLE_COMPONENT_AMOUNT_FIELDS };
  }
  const fields = templateComponentAmountFields(ast);
  return {
    includeBundlePresentation: templateHasComponentRows(ast) || fields.length > 0,
    bundleComponentAmountFields: fields,
  };
};
