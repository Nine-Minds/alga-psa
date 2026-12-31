import { localizeTimePresentation } from '../../../lib/invoice-template-ast/timePresentationLocalization';
import type { TemplateLabelTranslator } from '../../../lib/invoice-template-ast/i18nLabels';
import { exportWorkspaceToTemplateAst } from '../ast/workspaceAst';
import { snapshotWorkspaceNodesById, useInvoiceDesignerStore } from '../state/designerStore';
import type { TemplateAst } from '@alga-psa/types';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDroppable, useDraggable } from '@dnd-kit/core';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useDateFormat } from '@alga-psa/ui/lib/dateFormat/useDateFormat';
import type { CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import { CSS } from '@dnd-kit/utilities';
import clsx from 'clsx';
import { Languages } from 'lucide-react';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import type { WasmInvoiceViewModel } from '@alga-psa/types';
import { parseTemplateToken } from '../../../lib/invoice-template-ast/templateInterpolationFilters';
import { AlignmentGuide } from '../utils/layout';
import { DesignerNode } from '../state/designerStore';
import { DESIGNER_CANVAS_WIDTH, DESIGNER_CANVAS_HEIGHT } from '../constants/layout';
import { resolveFieldPreviewScaffold, resolveLabelPreviewScaffold, type DesignerTranslator } from './previewScaffolds';
import { resolveContainerLayoutStyle, resolveNodeBoxStyle } from '../utils/cssLayout';
import { resolveMediaFrameSize } from '../utils/mediaSizing';
import { getNodeLayout, getNodeMetadata, getNodeName, getNodeStyle } from '../utils/nodeProps';
import {
  isColumnHeaderTranslatable,
  isTranslatableValue,
  isTranslatableRef,
  isNodeLabelTranslatable,
  isNodeTextTranslatable,
} from '../utils/translatableText';
import { inferHeightMode } from '../utils/sizeModes';
import { DESIGNER_NODE_ID_ATTRIBUTE } from '../utils/canvasDom';
import { SelectionAdorner, type Frame, type HandleResetSize, type HandleResize, type ResizeHandle } from './SelectionAdorner';
import { CanvasRulers } from './CanvasRulers';
import { resolveInsertionTarget } from '../utils/structureEditing';
import {
  formatBoundValue,
  normalizeFieldFormat,
  resolveCanvasCollection,
  resolveCanvasRowScope,
  resolveFieldPreviewValue,
  resolveInvoiceBindingRawValue,
  resolveTableItemBindingRawValue,
} from '../preview/previewBindings';
import { evaluateTemplateAst, type TemplateEvaluationResult } from '../../../lib/invoice-template-ast/evaluator';
import { getDocumentBindingFields } from '../fields/documentBindingCatalog';


const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const translatableHint = (t?: DesignerTranslator): string =>
  t?.('designer.canvas.translatableHint', {
    defaultValue: "Translated automatically into the recipient's language. Edit it to use your own fixed text instead.",
  }) ?? "Translated automatically into the recipient's language. Edit it to use your own fixed text instead.";

/**
 * Marks canvas text that renders in the recipient's language, so authored
 * literals and auto-translated labels stop looking identical. Rendered only
 * while the value still round-trips as a translation key — editing the text
 * freezes it to a literal and the mark disappears.
 */
const TranslatableMark: React.FC<{ t?: DesignerTranslator }> = ({ t }) => (
  <Tooltip content={translatableHint(t)} delayDuration={200} className="max-w-[240px]">
    <span
      aria-label={translatableHint(t)}
      className="mr-1 inline-flex shrink-0 translate-y-[1px] cursor-help items-center rounded-sm border border-sky-200 bg-sky-50 p-px text-sky-600 dark:border-sky-800 dark:bg-sky-900/40 dark:text-sky-300"
      data-automation-id="designer-translatable-mark"
    >
      <Languages aria-hidden className="h-[9px] w-[9px]" />
    </span>
  </Tooltip>
);

export const CanvasDocumentPreviewContext = React.createContext<{ data: WasmInvoiceViewModel | null; locale?: string; presentationLabels?: Record<string, string> }>({ data: null });
const CanvasAstContext = React.createContext<TemplateAst | null | undefined>(undefined);

/** Where the next "+" lands, so the canvas can show it before the author commits. */
type InsertionMarker = {
  afterNodeId: string | null;
  beforeNodeId: string | null;
  emptyContainerId: string | null;
  horizontal: boolean;
};
const InsertionMarkerContext = React.createContext<InsertionMarker | null>(null);

interface DesignCanvasProps {
  nodes: DesignerNode[];
  selectedNodeId: string | null;
  activeReferenceNodeId?: string | null;
  constrainedCounterpartNodeIds?: Set<string>;
  showGuides: boolean;
  showRulers: boolean;
  gridSize: number;
  canvasScale: number;
  snapToGrid: boolean;
  guides: AlignmentGuide[];
  isDragActive: boolean;
  /** The block being dragged, shown dimmed in place. */
  draggingNodeId?: string | null;
  forcedDropTarget: string | 'canvas' | null;
  droppableId: string;
  onPointerLocationChange: (point: { x: number; y: number } | null) => void;
  onNodeSelect: (id: string | null) => void;
  onResize: HandleResize;
  onResetSize?: HandleResetSize;
  onTextEdit?: (id: string, text: string, commit: boolean) => void;
  readOnly?: boolean;
  previewData?: WasmInvoiceViewModel | null;
}

const GRID_COLOR = 'rgba(148, 163, 184, 0.25)';

const ALL_RESIZE_HANDLES: ResizeHandle[] = ['e', 'w', 's', 'se', 'sw'];

/** Sides a block can be resized from: a divider only gets wider, a spacer only taller. */
const resolveResizeHandles = (node: DesignerNode | undefined): ResizeHandle[] => {
  if (!node || node.allowResize === false || node.type === 'document' || node.type === 'page') return [];
  if (node.type === 'divider') return ['e', 'w'];
  if (node.type === 'spacer') return ['s'];
  return ALL_RESIZE_HANDLES;
};

interface CanvasNodeProps {
  node: DesignerNode;
  parentUsesFlowLayout: boolean;
  isSelected: boolean;
  isReferenceNode: boolean;
  isConstraintCounterpart: boolean;
  isInSelectionContext: boolean;
  hasActiveSelection: boolean;
  isDragActive: boolean;
  draggingNodeId: string | null;
  forcedDropTarget: string | 'canvas' | null;
  onSelect: (id: string | null) => void;
  onTextEdit?: (id: string, text: string, commit: boolean) => void;
  renderChildren: (parentId: string) => React.ReactNode;
  childExtents?: { maxRight: number; maxBottom: number };
  readOnly: boolean;
  previewData: WasmInvoiceViewModel | null;
  applySelectionDeemphasis: boolean;
}

type CanvasNodeDnd = {
  attributes: Record<string, any>;
  listeners: Record<string, any> | undefined;
  setNodeRef: (element: HTMLDivElement | null) => void;
  transform: any;
  transition?: string;
  isDragging: boolean;
};

type SectionBorderStyle = 'none' | 'light' | 'strong';
type FieldBorderStyle = 'none' | 'underline' | 'box';
type FontWeightStyle = 'normal' | 'medium' | 'semibold' | 'bold';
type TableBorderPreset = 'custom' | 'list' | 'boxed' | 'grid' | 'none';
type TableBorderConfig = {
  outer: boolean;
  rowDividers: boolean;
  columnDividers: boolean;
};

const INVOICE_BORDER_COLOR_CLASS = 'border-slate-300 dark:border-slate-600';
const INVOICE_BORDER_SUBTLE_COLOR_CLASS = 'border-slate-200 dark:border-slate-700';
const INVOICE_BORDER_STRONG_COLOR_CLASS = 'border-slate-400 dark:border-slate-500';
const FONT_WEIGHT_CLASS: Record<FontWeightStyle, string> = {
  normal: 'font-normal',
  medium: 'font-medium',
  semibold: 'font-semibold',
  bold: 'font-bold',
};

const resolveSectionBorderStyle = (metadata: Record<string, unknown>): SectionBorderStyle => {
  const candidate = metadata.sectionBorderStyle ?? metadata.sectionBorder;
  if (candidate === 'none' || candidate === 'strong') {
    return candidate;
  }
  return 'light';
};

const resolveFieldBorderStyle = (metadata: Record<string, unknown>): FieldBorderStyle => {
  const candidate = metadata.fieldBorderStyle;
  if (candidate === 'none' || candidate === 'underline') {
    return candidate;
  }
  return 'underline';
};

const resolveFontWeightStyle = (
  value: unknown,
  fallback: FontWeightStyle = 'normal'
): FontWeightStyle => {
  if (value === 'normal' || value === 'medium' || value === 'semibold' || value === 'bold') {
    return value;
  }
  return fallback;
};

const normalizeFontWeightCssValue = (value: unknown): string | number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed === 'normal') return 400;
  if (trimmed === 'medium') return 500;
  if (trimmed === 'semibold') return 600;
  if (trimmed === 'bold') return 700;
  return trimmed;
};

const normalizeCssStringOrNumber = (value: unknown): string | number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const resolveLabelInlineStyle = (metadata: Record<string, unknown>): React.CSSProperties | undefined => {
  const labelStyle = metadata.labelStyle;
  const inline =
    typeof labelStyle === 'object' && labelStyle !== null && !Array.isArray(labelStyle) &&
    typeof (labelStyle as { inline?: unknown }).inline === 'object' &&
    (labelStyle as { inline?: unknown }).inline !== null &&
    !Array.isArray((labelStyle as { inline?: unknown }).inline)
      ? ((labelStyle as { inline: Record<string, unknown> }).inline)
      : null;

  const resolved: React.CSSProperties = {};
  if (inline) {
    const color = typeof inline.color === 'string' && inline.color.trim().length > 0 ? inline.color.trim() : undefined;
    const fontSize = typeof inline.fontSize === 'string' && inline.fontSize.trim().length > 0 ? inline.fontSize.trim() : undefined;
    const fontFamily = typeof inline.fontFamily === 'string' && inline.fontFamily.trim().length > 0 ? inline.fontFamily.trim() : undefined;
    const fontStyle = typeof inline.fontStyle === 'string' && inline.fontStyle.trim().length > 0 ? inline.fontStyle.trim() : undefined;
    const lineHeight = normalizeCssStringOrNumber(inline.lineHeight);
    const textAlign = typeof inline.textAlign === 'string' && inline.textAlign.trim().length > 0 ? inline.textAlign.trim() : undefined;
    const fontWeight = normalizeFontWeightCssValue(inline.fontWeight);

    if (color) resolved.color = color;
    if (fontSize) resolved.fontSize = fontSize;
    if (fontFamily) resolved.fontFamily = fontFamily;
    if (fontStyle) resolved.fontStyle = fontStyle;
    if (lineHeight !== undefined) resolved.lineHeight = lineHeight;
    if (textAlign === 'left' || textAlign === 'center' || textAlign === 'right' || textAlign === 'justify') {
      resolved.textAlign = textAlign;
    }
    if (fontWeight !== undefined) resolved.fontWeight = fontWeight;
  }

  if (resolved.fontWeight === undefined) {
    const legacyFontWeight = normalizeFontWeightCssValue(metadata.labelFontWeight ?? metadata.fontWeight);
    if (legacyFontWeight !== undefined) {
      resolved.fontWeight = legacyFontWeight;
    }
  }

  return Object.keys(resolved).length > 0 ? resolved : undefined;
};

/**
 * The authored typography of a text-bearing node, applied to the element that
 * actually holds the text so the canvas matches the rendered document. Color
 * travels as a custom property: it paints on the light page and yields to the
 * theme's text color in dark mode, where the page itself is dark.
 */
const resolveAuthoredTypography = (
  style: ReturnType<typeof getNodeStyle>
): { style: React.CSSProperties; hasSize: boolean; hasColor: boolean } => {
  const resolved: React.CSSProperties & Record<string, unknown> = {};
  if (!style) {
    return { style: resolved, hasSize: false, hasColor: false };
  }
  const fontSize = normalizeCssStringOrNumber(style.fontSize);
  const fontWeight = normalizeFontWeightCssValue(style.fontWeight);
  const lineHeight = normalizeCssStringOrNumber(style.lineHeight);
  const fontFamily = normalizeCssStringOrNumber(style.fontFamily);
  const fontStyle = normalizeCssStringOrNumber(style.fontStyle);
  const color = normalizeCssStringOrNumber(style.color);
  if (fontSize !== undefined) resolved.fontSize = fontSize;
  if (fontWeight !== undefined) resolved.fontWeight = fontWeight as React.CSSProperties['fontWeight'];
  if (lineHeight !== undefined) resolved.lineHeight = lineHeight;
  if (fontFamily !== undefined) resolved.fontFamily = String(fontFamily);
  if (fontStyle !== undefined) resolved.fontStyle = String(fontStyle);
  if (style.textAlign) resolved.textAlign = style.textAlign;
  if (color !== undefined) resolved['--designer-authored-color'] = String(color);
  return { style: resolved, hasSize: fontSize !== undefined, hasColor: color !== undefined };
};

/** Where a press counts as "on a block": the block itself or the selection adorner's handles. */
const PRESS_ON_BLOCK_SELECTOR = `[${DESIGNER_NODE_ID_ATTRIBUTE}], [data-automation-id="designer-selection-adorner"], [data-automation-id^="designer-resize-handle-"]`;

const AUTHORED_COLOR_CLASS = '[color:var(--designer-authored-color)] dark:[color:inherit]';

// Authored surfaces win over the designer's structural chrome on the light page.
const AUTHORED_SURFACE_CSS = `
html:not(.dark) .designer-authored-bg { background-color: var(--designer-authored-bg) !important; }
html:not(.dark) .designer-authored-border { border: var(--designer-authored-border) !important; }
`;

const resolveTableBorderPreset = (metadata: Record<string, unknown>): TableBorderPreset => {
  const candidate = metadata.tableBorderPreset;
  if (candidate === 'list' || candidate === 'boxed' || candidate === 'grid' || candidate === 'none') {
    return candidate;
  }
  return 'custom';
};

const resolveTableBorderConfig = (metadata: Record<string, unknown>): TableBorderConfig => {
  const preset = resolveTableBorderPreset(metadata);
  if (preset === 'list') {
    return { outer: false, rowDividers: true, columnDividers: false };
  }
  if (preset === 'boxed') {
    return { outer: true, rowDividers: true, columnDividers: false };
  }
  if (preset === 'grid') {
    return { outer: true, rowDividers: true, columnDividers: true };
  }
  if (preset === 'none') {
    return { outer: false, rowDividers: false, columnDividers: false };
  }

  return {
    outer: metadata.tableOuterBorder !== false,
    rowDividers: metadata.tableRowDividers !== false,
    columnDividers: metadata.tableColumnDividers === true,
  };
};

const TABLE_COLUMN_WIDTH_FALLBACKS = [220, 60, 100, 120];

const resolveTableColumnPixelWidth = (column: Record<string, unknown>, index: number): number => {
  const configuredWidth = Number(column.width);
  if (Number.isFinite(configuredWidth) && configuredWidth > 0) {
    return configuredWidth;
  }
  return TABLE_COLUMN_WIDTH_FALLBACKS[index] ?? 120;
};

const readColumnInlineStyle = (column: Record<string, unknown>): Record<string, unknown> => {
  const style = column.style;
  return isRecord(style) && isRecord(style.inline) ? (style.inline as Record<string, unknown>) : {};
};

const readColumnCssWidth = (column: Record<string, unknown>): string | null => {
  const width = readColumnInlineStyle(column).width;
  return typeof width === 'string' && width.trim().length > 0 ? width.trim() : null;
};

// Mirrors the renderer: an authored alignment wins, numbers default to the right.
const resolveTableColumnTextAlign = (column: Record<string, unknown>): React.CSSProperties['textAlign'] => {
  const authored = readColumnInlineStyle(column).textAlign;
  if (authored === 'left' || authored === 'center' || authored === 'right' || authored === 'justify') {
    return authored;
  }
  const format = asTrimmedString(column.format) || asTrimmedString(column.type);
  return format === 'number' || format === 'currency' ? 'right' : undefined;
};

const resolveTableGridTemplateColumns = (columns: Array<Record<string, unknown>>): string => {
  if (columns.length === 0) {
    return '1fr';
  }
  // Authored CSS widths are what the document renders, so the canvas uses them
  // verbatim; unsized columns share the remaining space.
  if (columns.some((column) => readColumnCssWidth(column) !== null)) {
    return columns.map((column) => readColumnCssWidth(column) ?? 'minmax(0, 1fr)').join(' ');
  }
  const widths = columns.map((column, index) => resolveTableColumnPixelWidth(column, index));
  const totalWidth = widths.reduce((sum, width) => sum + width, 0);
  if (!Number.isFinite(totalWidth) || totalWidth <= 0) {
    return `repeat(${columns.length}, minmax(0, 1fr))`;
  }
  return widths
    .map((width) => `${(Math.round((width / totalWidth) * 100000) / 1000).toFixed(3).replace(/\.?0+$/, '')}%`)
    .join(' ');
};

const resolveSectionBorderClasses = (style: SectionBorderStyle) => {
  if (style === 'none') {
    return 'border border-transparent';
  }
  if (style === 'strong') {
    return `border ${INVOICE_BORDER_STRONG_COLOR_CLASS} rounded-md`;
  }
  return `border ${INVOICE_BORDER_COLOR_CLASS} rounded-sm`;
};

const resolveFieldBorderClasses = (style: FieldBorderStyle) => {
  if (style === 'none') {
    return 'px-1 py-0.5 flex items-center bg-transparent border border-transparent';
  }
  if (style === 'underline') {
    return `px-1 py-0.5 flex items-center bg-transparent border-0 border-b ${INVOICE_BORDER_COLOR_CLASS} rounded-none`;
  }
  return `px-2 py-1.5 flex items-center border ${INVOICE_BORDER_COLOR_CLASS} rounded-sm bg-transparent`;
};

type PreviewContentResult = {
  content: React.ReactNode;
  isPlaceholder?: boolean;
  singleLine?: boolean;
};

type TotalsRowPreviewModel = {
  label: string;
  bindingKey: string;
  previewValue: string;
  isGrandTotal: boolean;
};

const placeholderPreviewClassName = 'block truncate text-[11px] font-normal text-slate-400/95 italic';

const renderPlaceholderPreview = (text: string): React.ReactNode => (
  <span className={placeholderPreviewClassName} title={text}>
    {text}
  </span>
);

const isRenderableCanvasNode = (node: DesignerNode | null | undefined): boolean =>
  Boolean(node && node.type !== 'document' && node.type !== 'page');

const hasRenderableActiveSelection = (nodes: DesignerNode[], selectedNodeId: string | null): boolean => {
  if (!selectedNodeId) {
    return false;
  }
  const selectedNode = nodes.find((node) => node.id === selectedNodeId);
  return isRenderableCanvasNode(selectedNode);
};

const collectSelectionContextNodeIds = (nodes: DesignerNode[], selectedNodeId: string | null): Set<string> => {
  const contextIds = new Set<string>();
  if (!selectedNodeId) {
    return contextIds;
  }

  const nodesById = new Map(nodes.map((node) => [node.id, node] as const));
  const selectedNode = nodesById.get(selectedNodeId);
  if (!selectedNode || !isRenderableCanvasNode(selectedNode)) {
    return contextIds;
  }

  const childrenByParent = new Map<string, string[]>();
  nodes.forEach((node) => {
    if (!node.parentId) {
      return;
    }
    const existing = childrenByParent.get(node.parentId);
    if (existing) {
      existing.push(node.id);
    } else {
      childrenByParent.set(node.parentId, [node.id]);
    }
  });

  // Keep selected node and all ancestors fully opaque.
  let current: DesignerNode | undefined = selectedNode;
  while (current) {
    contextIds.add(current.id);
    current = current.parentId ? nodesById.get(current.parentId) : undefined;
  }

  // Keep selected node subtree fully opaque.
  const stack = [selectedNode.id];
  while (stack.length > 0) {
    const parentId = stack.pop();
    if (!parentId) {
      continue;
    }
    const childIds = childrenByParent.get(parentId) ?? [];
    childIds.forEach((childId) => {
      if (contextIds.has(childId)) {
        return;
      }
      contextIds.add(childId);
      stack.push(childId);
    });
  }

  return contextIds;
};

const hasMovedBeyondThreshold = (
  start: { x: number; y: number } | null,
  current: { x: number; y: number },
  threshold = 3
): boolean => {
  if (!start) {
    return false;
  }
  return Math.abs(current.x - start.x) > threshold || Math.abs(current.y - start.y) > threshold;
};

/** True when a block other than the page is selected and contains `nodeId`. */
const isInsideSelectedContainer = (nodeId: string): boolean => {
  const { selectedNodeId, nodesById } = useInvoiceDesignerStore.getState();
  if (!selectedNodeId || selectedNodeId === nodeId) return false;
  const selected = nodesById[selectedNodeId];
  if (!selected || selected.type === 'page' || selected.type === 'document') return false;
  let current = nodesById[nodeId]?.parentId ?? null;
  while (current) {
    if (current === selectedNodeId) return true;
    current = nodesById[current]?.parentId ?? null;
  }
  return false;
};

const shouldDeemphasizeNode = (
  hasActiveSelection: boolean,
  isInSelectionContext: boolean,
  isDragging: boolean
): boolean => hasActiveSelection && !isInSelectionContext && !isDragging;

const asTrimmedString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const resolveTextInterpolationValue = (
  previewData: WasmInvoiceViewModel | null,
  bindingPath: string,
  scope?: Record<string, unknown>
): string | null => {
  const parsedToken = parseTemplateToken(bindingPath);
  if (!parsedToken || !parsedToken.path) {
    return null;
  }

  const rawValue = resolveInvoiceBindingRawValue(previewData, parsedToken.path, scope);
  if (rawValue === null || rawValue === undefined) {
    return null;
  }

  if (parsedToken.filter === 'currency') {
    return formatBoundValue(rawValue, 'currency', previewData?.currencyCode ?? 'USD');
  }

  return String(rawValue);
};

const isTotalsRowType = (type: DesignerNode['type']): type is 'subtotal' | 'tax' | 'discount' | 'custom-total' =>
  type === 'subtotal' || type === 'tax' || type === 'discount' || type === 'custom-total';

const resolveTotalsRowLabelFallback = (
  type: 'subtotal' | 'tax' | 'discount' | 'custom-total',
  t?: DesignerTranslator
): string => {
  switch (type) {
    case 'subtotal':
      return t?.('designer.canvas.subtotal', { defaultValue: 'Subtotal' }) ?? 'Subtotal';
    case 'tax':
      return t?.('designer.canvas.tax', { defaultValue: 'Tax' }) ?? 'Tax';
    case 'discount':
      return t?.('designer.canvas.discounts', { defaultValue: 'Discounts' }) ?? 'Discounts';
    case 'custom-total':
      return t?.('designer.canvas.total', { defaultValue: 'Total' }) ?? 'Total';
  }
};

const resolveTotalsRowBindingFallback = (type: 'subtotal' | 'tax' | 'discount' | 'custom-total'): string => {
  switch (type) {
    case 'subtotal':
      return 'invoice.subtotal';
    case 'tax':
      return 'invoice.tax';
    case 'discount':
      return 'invoice.discountTotal';
    case 'custom-total':
      return 'invoice.total';
  }
};

const resolveTotalsRowAmountFallbackMinorUnits = (type: 'subtotal' | 'tax' | 'discount' | 'custom-total'): number => {
  switch (type) {
    case 'subtotal':
      return 120000;
    case 'tax':
      return 9600;
    case 'discount':
      // Positive magnitude, like the bound `discountTotal`. Sample: 125000 gross - 5000 = 120000 net.
      return 5000;
    case 'custom-total':
      return 129600;
  }
};

const resolveTotalsRowAmountFallback = (
  type: 'subtotal' | 'tax' | 'discount' | 'custom-total',
  currencyCode: string
): string => formatBoundValue(resolveTotalsRowAmountFallbackMinorUnits(type), 'currency', currencyCode) ?? '';

const isCatalogInvoiceBinding = (bindingKey: string): boolean =>
  getDocumentBindingFields('invoice').some((field) => field.path === bindingKey);

const resolveTotalsRowPreviewModel = (
  node: DesignerNode,
  previewData: WasmInvoiceViewModel | null = null,
  locale?: string,
  t?: DesignerTranslator
): TotalsRowPreviewModel => {
  const currencyCode = previewData?.currencyCode ?? 'USD';
  if (!isTotalsRowType(node.type)) {
    return {
      label: 'Value',
      bindingKey: 'binding',
      previewValue: formatBoundValue(0, 'currency', currencyCode) ?? '',
      isGrandTotal: false,
    };
  }

  const metadata = getNodeMetadata(node);
  const fallbackLabel = resolveTotalsRowLabelFallback(node.type, t);
  const label = asTrimmedString(metadata.label) || fallbackLabel;
  const bindingKey = asTrimmedString(metadata.bindingKey) || resolveTotalsRowBindingFallback(node.type);
  const format = normalizeFieldFormat(metadata.format ?? 'currency');
  const boundValue = formatBoundValue(
    resolveInvoiceBindingRawValue(previewData, bindingKey),
    format,
    currencyCode,
    locale
  );
  const previewValue =
    boundValue ||
    asTrimmedString(metadata.previewValue) ||
    asTrimmedString(metadata.sampleValue) ||
    // A Discount Row still bound to the legacy, never-published `invoice.discount` path is blank in
    // real renders, so it is blank here too rather than showing a sample amount.
    (node.type === 'discount' && !isCatalogInvoiceBinding(bindingKey)
      ? ''
      : resolveTotalsRowAmountFallback(node.type, currencyCode));
  const isGrandTotal = /\b(grand total|amount due|balance due|total due)\b/i.test(label);

  return {
    label,
    bindingKey,
    previewValue,
    isGrandTotal,
  };
};

type CanvasBundleChildRows = {
  sourcePath?: string;
  itemBinding?: string;
  parentBlankColumns?: string[];
  cells?: Record<string, {
    value?: { type?: string; path?: string };
    format?: string;
    lines?: Array<{ id?: string; value?: { path?: string }; supplemental?: boolean; style?: { inline?: React.CSSProperties } }>;
    change?: { value?: { path?: string }; format?: string };
  }>;
};

/** Resolve a `component.field[|daterange]` path against one sample component row. */
const resolveCanvasComponentValue = (component: Record<string, unknown>, rawPath: string | undefined, binding: string): unknown => {
  if (!rawPath) return undefined;
  const [path, filter] = rawPath.split('|');
  const field = path.startsWith(`${binding}.`) ? path.slice(binding.length + 1) : path;
  if (filter === 'daterange') {
    const start = component.periodLabelStart;
    const end = component.periodLabelEnd;
    return typeof start === 'string' && start ? (typeof end === 'string' && end ? `${start} – ${end}` : start) : undefined;
  }
  return component[field];
};

const formatCanvasSignedChange = (value: unknown): { text: string; positive: boolean } | null => {
  const n = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(n) || n === 0) return null;
  return n > 0 ? { text: `+${n}`, positive: true } : { text: `\u2212${Math.abs(n)}`, positive: false };
};

const renderTablePreview = (
  metadata: Record<string, unknown>,
  previewData: WasmInvoiceViewModel | null,
  options: { fillHeight: boolean; t?: DesignerTranslator; ast?: TemplateAst | null; locale?: string; dateFormat?: CountryDateFormat; scope?: Record<string, unknown>; presentationTranslator?: TemplateLabelTranslator }
): React.ReactNode => {
  const borderConfig = resolveTableBorderConfig(metadata);
  const headerWeightClass = FONT_WEIGHT_CLASS[
    resolveFontWeightStyle(metadata.tableHeaderFontWeight, 'semibold')
  ];
  const columns = Array.isArray((metadata as { columns?: unknown }).columns)
    ? (metadata as { columns: Array<Record<string, unknown>> }).columns
    : [];
  const sourceBindingId =
    asTrimmedString((metadata as { collectionBindingKey?: unknown }).collectionBindingKey) ||
    asTrimmedString((metadata as { collectionPath?: unknown }).collectionPath) ||
    'items';
  const { rows: neutralRows, diagnostic } = resolveCanvasCollection(previewData, sourceBindingId, options.ast, options.scope);
  const rows = localizeTimePresentation(neutralRows, options.presentationTranslator);

  const resolvedColumns =
    columns.length > 0
      ? columns
      : [
          { id: 'col-desc', header: options.t?.('invoiceDesigner.tableEditor.presets.description.label', { defaultValue: 'Description' }) ?? 'Description', key: 'item.description', type: 'text' },
          { id: 'col-qty', header: options.t?.('invoiceDesigner.tableEditor.presets.quantity.label', { defaultValue: 'Qty' }) ?? 'Qty', key: 'item.quantity', type: 'number' },
          { id: 'col-rate', header: options.t?.('invoiceDesigner.tableEditor.presets.unitPrice.label', { defaultValue: 'Rate' }) ?? 'Rate', key: 'item.unitPrice', type: 'currency' },
          { id: 'col-total', header: options.t?.('invoiceDesigner.tableEditor.presets.amount.label', { defaultValue: 'Amount' }) ?? 'Amount', key: 'item.total', type: 'currency' },
        ];
  const visibleColumns = resolvedColumns;
  const tableGridTemplateColumns = resolveTableGridTemplateColumns(visibleColumns);
  const visibleRows = rows.slice(0, 5);

  return (
    <div
      className={clsx(
        options.fillHeight ? 'h-full' : 'h-auto',
        'overflow-hidden text-[10px] text-slate-700 dark:text-slate-300 rounded-sm bg-white dark:bg-slate-800',
        borderConfig.outer && ['border', INVOICE_BORDER_STRONG_COLOR_CLASS]
      )}
    >
      {diagnostic && (
        <div role="alert">
          {options.ast === null
            ? options.t?.('designer.canvas.layoutNotEvaluated', { defaultValue: 'The current layout cannot be evaluated.' }) ?? diagnostic
            : diagnostic}
        </div>
      )}
      <div
        className={clsx(
          'grid gap-0 pb-1 uppercase tracking-wide',
          !metadata.headerBackgroundColor && 'text-slate-500',
          headerWeightClass,
          borderConfig.rowDividers && ['border-b', INVOICE_BORDER_COLOR_CLASS]
        )}
        style={{
          gridTemplateColumns: tableGridTemplateColumns,
          ...(metadata.headerBackgroundColor ? { backgroundColor: String(metadata.headerBackgroundColor), borderRadius: '2px 2px 0 0' } : {}),
          ...(metadata.headerColor ? { color: String(metadata.headerColor) } : {}),
        }}
      >
        {visibleColumns.map((column, index) => (
          <span
            key={String(column.id ?? column.key ?? 'column')}
            style={{ textAlign: resolveTableColumnTextAlign(column) }}
            className={clsx(
              'truncate px-1 py-1',
              borderConfig.columnDividers &&
                index < visibleColumns.length - 1 && ['border-r', INVOICE_BORDER_SUBTLE_COLOR_CLASS]
            )}
          >
            {isColumnHeaderTranslatable(column) && <TranslatableMark t={options.t} />}
            {isColumnHeaderTranslatable(column) && isTranslatableRef(column.__astHeaderI18n)
              ? options.presentationTranslator?.(column.__astHeaderI18n.i18nKey, { defaultValue: column.__astHeaderI18n.defaultValue }) ?? column.__astHeaderI18n.defaultValue
              : String(column.header ?? column.key ?? options.t?.('invoiceDesigner.tableEditor.columns.itemLabel', { defaultValue: 'Column' }) ?? 'Column')}
          </span>
        ))}
      </div>
      {visibleRows.length === 0 ? (
        <div className="px-2 py-2 text-slate-400 italic">{isTranslatableValue(metadata.emptyStateText, metadata.__astEmptyStateTextI18n) && isTranslatableRef(metadata.__astEmptyStateTextI18n)
          ? options.presentationTranslator?.(metadata.__astEmptyStateTextI18n.i18nKey, { defaultValue: metadata.__astEmptyStateTextI18n.defaultValue }) ?? metadata.__astEmptyStateTextI18n.defaultValue
          : asTrimmedString(metadata.emptyStateText) || options.t?.('designer.canvas.noLineItems', { defaultValue: 'No line items' }) || 'No line items'}</div>
      ) : (
        <div className="pt-1">
          {visibleRows.map((item, rowIndex) => {
            const rowKey = String(item.id ?? item.key ?? rowIndex);
            const childRows = isRecord((metadata as { bundleChildRows?: unknown }).bundleChildRows)
              ? ((metadata as { bundleChildRows: CanvasBundleChildRows }).bundleChildRows)
              : null;
            const childBinding = childRows?.itemBinding || 'component';
            const sourceField = (childRows?.sourcePath || 'item.components').replace(/^item\./, '');
            const components = childRows && Array.isArray((item as Record<string, unknown>)[sourceField])
              ? ((item as Record<string, unknown>)[sourceField] as Array<Record<string, unknown>>)
              : [];
            const blankColumns = new Set(components.length > 0 ? childRows?.parentBlankColumns ?? [] : []);
            return (
            <React.Fragment key={rowKey}>
            <div
                className={clsx(
                  'grid gap-0',
                  borderConfig.rowDividers &&
                    rowIndex < visibleRows.length - 1 && ['border-b', INVOICE_BORDER_SUBTLE_COLOR_CLASS]
                )}
                style={{ gridTemplateColumns: tableGridTemplateColumns }}
              >
              {visibleColumns.map((column, columnIndex) => {
                if (blankColumns.has(String(column.id))) {
                  return <span key={`${rowKey}-${String(column.id ?? column.key)}-blank`} className="px-1 py-0.5" />;
                }
                const key = asTrimmedString(column.key);
                const type = normalizeFieldFormat(column.type);
                const rowBinding = asTrimmedString(metadata.__astTableItemBinding) || 'item';
                const lineRecords = Array.isArray((column as { lines?: unknown }).lines)
                  ? ((column as { lines: Array<Record<string, unknown>> }).lines)
                  : [];
                const styleOf = (styleRef: unknown): React.CSSProperties | undefined =>
                  isRecord(styleRef) && isRecord((styleRef as { inline?: unknown }).inline)
                    ? ((styleRef as { inline: React.CSSProperties }).inline)
                    : undefined;

                if (lineRecords.length > 0) {
                  const renderedLines = lineRecords
                    .map((line) => {
                      const lineKey = asTrimmedString(line.key);
                      const lineRaw = resolveTableItemBindingRawValue(previewData, item, lineKey, rowBinding);
                      const lineText = formatBoundValue(lineRaw, 'text', previewData?.currencyCode ?? 'USD', options.locale) ?? '';
                      return { id: String(line.id ?? lineKey), text: lineText, style: styleOf(line.style) };
                    })
                    .filter((line) => line.text !== '');
                  const fallback = renderedLines.length === 0
                    ? formatBoundValue(
                        resolveTableItemBindingRawValue(previewData, item, key, rowBinding),
                        type,
                        previewData?.currencyCode ?? 'USD',
                        options.locale,
                        options.dateFormat,
                      ) ?? ''
                    : null;
                  return (
                    <span
                      key={`${rowKey}-${String(column.id ?? key)}`}
                      style={{ textAlign: resolveTableColumnTextAlign(column) }}
                      className={clsx(
                        'flex min-w-0 flex-col px-1 py-0.5',
                        borderConfig.columnDividers &&
                          columnIndex < visibleColumns.length - 1 && ['border-r', INVOICE_BORDER_SUBTLE_COLOR_CLASS]
                      )}
                    >
                      {fallback !== null
                        ? fallback
                        : renderedLines.map((line, lineIndex) => (
                            <span
                              key={`${rowKey}-${String(column.id ?? key)}-line-${line.id}-${lineIndex}`}
                              className="truncate"
                              style={line.style}
                            >
                              {line.text}
                            </span>
                          ))}
                    </span>
                  );
                }

                const rawValue = resolveTableItemBindingRawValue(previewData, item, key, rowBinding);
                const text = formatBoundValue(rawValue, type, previewData?.currencyCode ?? 'USD', options.locale, options.dateFormat) ?? '—';
                return (
                  <span
                    key={`${rowKey}-${String(column.id ?? key)}`}
                    style={{ textAlign: resolveTableColumnTextAlign(column) }}
                    className={clsx(
                      'truncate px-1 py-0.5',
                      borderConfig.columnDividers &&
                        columnIndex < visibleColumns.length - 1 && ['border-r', INVOICE_BORDER_SUBTLE_COLOR_CLASS]
                    )}
                  >
                    {text}
                  </span>
                );
              })}
            </div>
            {components.map((component, componentIndex) => (
              <div
                key={`${rowKey}-component-${componentIndex}`}
                data-testid="canvas-bundle-component-row"
                className="grid gap-0 text-slate-600 dark:text-slate-400"
                style={{ gridTemplateColumns: tableGridTemplateColumns }}
              >
                {visibleColumns.map((column) => {
                  const cell = childRows?.cells?.[String(column.id)];
                  const cellKey = `${rowKey}-component-${componentIndex}-${String(column.id ?? column.key)}`;
                  const align = { textAlign: resolveTableColumnTextAlign(column) } as React.CSSProperties;
                  if (!cell) return <span key={cellKey} className="px-1 py-0.5" />;
                  const currency = previewData?.currencyCode ?? 'USD';
                  const format = normalizeFieldFormat(cell.format ?? 'text');
                  const change = formatCanvasSignedChange(resolveCanvasComponentValue(component, cell.change?.value?.path, childBinding));
                  const lines = (cell.lines ?? [])
                    .map((line, lineIndex) => {
                      const raw = resolveCanvasComponentValue(component, line.value?.path, childBinding);
                      const text = formatBoundValue(raw, 'text', currency, options.locale) ?? '';
                      return { id: `${line.id ?? lineIndex}`, text, supplemental: Boolean(line.supplemental), style: line.style?.inline };
                    })
                    .filter((line) => line.text !== '');
                  if (lines.length > 0) {
                    return (
                      <span key={cellKey} style={align} className="flex min-w-0 flex-col pl-4 pr-1 py-0.5">
                        {lines.map((line) => (
                          <span key={line.id} className="truncate" style={line.style}>{line.text}</span>
                        ))}
                      </span>
                    );
                  }
                  const raw = resolveCanvasComponentValue(component, cell.value?.path, childBinding);
                  const text = formatBoundValue(raw, format, currency, options.locale, options.dateFormat) ?? '';
                  return (
                    <span key={cellKey} style={align} className="truncate px-1 py-0.5">
                      {text}
                      {change && (
                        <span className={clsx('ml-1 text-[9px] font-medium', change.positive ? 'text-green-600' : 'text-red-600')}>
                          {change.text}
                        </span>
                      )}
                    </span>
                  );
                })}
              </div>
            ))}
            </React.Fragment>
            );
          })}
        </div>
      )}
      {rows.length > 5 && <div className="px-1 pt-1 text-[10px] text-slate-400">{options.t?.('designer.canvas.moreRows', { count: rows.length - 5, defaultValue: '+{{count}} more rows' }) ?? `+${rows.length - 5} more rows`}</div>}
    </div>
  );
};

const renderTotalsSummaryPreview = (previewData: WasmInvoiceViewModel | null, t?: DesignerTranslator, locale?: string): React.ReactNode => {
  const currencyCode = previewData?.currencyCode ?? 'USD';
  const zeroAmount = formatBoundValue(0, 'currency', currencyCode) ?? '';
  const subtotal = formatBoundValue(previewData?.subtotal ?? null, 'currency', currencyCode, locale) ?? zeroAmount;
  const tax = formatBoundValue(previewData?.tax ?? null, 'currency', currencyCode, locale) ?? zeroAmount;
  const total = formatBoundValue(previewData?.total ?? null, 'currency', currencyCode, locale) ?? zeroAmount;
  return (
    <div className="space-y-fact text-[11px]">
      <div className="flex items-center justify-between text-slate-600">
        <span>{t?.('designer.canvas.subtotal', { defaultValue: 'Subtotal' }) ?? 'Subtotal'}</span>
        <span className="tabular-nums font-medium">{subtotal}</span>
      </div>
      <div className="flex items-center justify-between text-slate-600">
        <span>{t?.('designer.canvas.tax', { defaultValue: 'Tax' }) ?? 'Tax'}</span>
        <span className="tabular-nums font-medium">{tax}</span>
      </div>
      <div className={clsx('flex items-center justify-between border-t pt-1 font-semibold text-slate-900', INVOICE_BORDER_COLOR_CLASS)}>
        <span>{t?.('designer.canvas.total', { defaultValue: 'Total' }) ?? 'Total'}</span>
        <span className="tabular-nums">{total}</span>
      </div>
    </div>
  );
};

const isCanvasTotalsRowRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as { id?: unknown }).id === 'string';

const getModelPathValue = (model: unknown, path: string): unknown => {
  let cursor: unknown = model;
  for (const segment of path.split('.').filter(Boolean)) {
    if (cursor === null || typeof cursor !== 'object') {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
};

/**
 * Best-effort raw amount for a saved totals row, mirroring the template
 * renderer's precedence: totals keyed by row id first, then the authored value
 * expression. Evaluation is only available when the canvas has real preview
 * data; rows that still cannot resolve render a neutral placeholder.
 */
const resolveCanvasTotalsRowRaw = (
  row: Record<string, unknown>,
  evaluation: TemplateEvaluationResult | null,
  previewData: WasmInvoiceViewModel | null
): unknown => {
  const rowId = asTrimmedString(row.id);
  if (evaluation && rowId.length > 0) {
    const totalsValue = getModelPathValue(evaluation.totals, rowId);
    if (totalsValue !== undefined) {
      return totalsValue;
    }
  }
  const expression = isRecord(row.valueExpression) ? (row.valueExpression as Record<string, unknown>) : null;
  if (expression?.type === 'literal') {
    return expression.value;
  }
  const valuePath = asTrimmedString(row.valuePath);
  const expressionBindingId =
    expression?.type === 'binding' ? asTrimmedString(expression.bindingId) : '';
  const pathFallback =
    valuePath ||
    (expression?.type === 'path' ? asTrimmedString(expression.path) : '');

  if (expression?.type === 'path' && evaluation && pathFallback.length > 0) {
    const fromInvoice = getModelPathValue(evaluation.bindings?.invoice, pathFallback);
    if (fromInvoice !== undefined) {
      return fromInvoice;
    }
  }
  if (evaluation && expressionBindingId.length > 0) {
    const bound = evaluation.bindings[expressionBindingId];
    if (bound !== undefined) {
      return bound;
    }
  }
  for (const candidate of [pathFallback, expressionBindingId]) {
    if (candidate.length === 0) {
      continue;
    }
    const raw = resolveInvoiceBindingRawValue(previewData, candidate);
    if (raw !== null && raw !== undefined) {
      return raw;
    }
  }
  return undefined;
};

const renderTotalsRowsPreview = (
  metadata: Record<string, unknown>,
  previewData: WasmInvoiceViewModel | null,
  ast: TemplateAst | null | undefined,
  t?: DesignerTranslator,
  locale?: string,
  presentationTranslator?: TemplateLabelTranslator
): React.ReactNode => {
  const rows = Array.isArray(metadata.totalsRows) ? metadata.totalsRows.filter(isCanvasTotalsRowRecord) : [];
  if (rows.length === 0) {
    return renderTotalsSummaryPreview(previewData, t, locale);
  }

  const currencyCode = previewData?.currencyCode ?? 'USD';
  let evaluation: TemplateEvaluationResult | null = null;
  if (ast && previewData) {
    try {
      evaluation = evaluateTemplateAst(ast, previewData as unknown as Record<string, unknown>);
    } catch {
      evaluation = null;
    }
  }

  return (
    <div className="space-y-fact" data-automation-id="designer-canvas-totals-rows">
      {rows.map((row) => {
        const rowId = asTrimmedString(row.id);
        const inlineRowStyle = isRecord(row.style) && isRecord(row.style.inline)
          ? (row.style.inline as Record<string, unknown>)
          : {};
        const inlineLabelStyle = isRecord(row.labelStyle) && isRecord(row.labelStyle.inline)
          ? (row.labelStyle.inline as Record<string, unknown>)
          : {};
        const emphasize = row.emphasize === true;
        const mergedRowStyle: React.CSSProperties = {
          ...(emphasize ? { fontWeight: 600 } : {}),
          ...(inlineRowStyle as React.CSSProperties),
        };
        const labelStyle = inlineLabelStyle as React.CSSProperties;

        const ref = isRecord(row.__astLabelI18n) ? (row.__astLabelI18n as Record<string, unknown>) : null;
        const fallbackLabel = asTrimmedString(row.label) || asTrimmedString(ref?.defaultValue) || rowId;
        const displayLabel =
          ref && typeof ref.i18nKey === 'string'
            ? presentationTranslator?.(ref.i18nKey, { defaultValue: fallbackLabel }) ?? fallbackLabel
            : fallbackLabel;

        const raw = resolveCanvasTotalsRowRaw(row, evaluation, previewData);
        const rowFormat = normalizeFieldFormat(asTrimmedString(row.format) || asTrimmedString(row.type) || 'currency');
        const amount = raw !== undefined
          ? formatBoundValue(raw, rowFormat, currencyCode, locale) ?? '—'
          : '—';

        return (
          <div
            key={rowId}
            className="flex items-center justify-between gap-toolbar"
            style={mergedRowStyle}
            data-automation-id={`designer-canvas-total-row-${rowId.replace(/[^a-zA-Z0-9_-]/g, '-')}`}
          >
            <span className="min-w-0 truncate" style={labelStyle}>
              {displayLabel}
            </span>
            <span className="shrink-0 tabular-nums">{amount}</span>
          </div>
        );
      })}
    </div>
  );
};


const getPreviewContent = (node: DesignerNode, previewData: WasmInvoiceViewModel | null, t?: DesignerTranslator, ast?: TemplateAst | null, locale?: string, scope?: Record<string, unknown>, presentationTranslator?: TemplateLabelTranslator, dateFormat?: CountryDateFormat): PreviewContentResult => {
  const metadata = getNodeMetadata(node);
  // Translate display-only field/text values; tables retain the neutral input
  // and localize their rows only after resolving transforms.
  const displayData = localizeTimePresentation(previewData, presentationTranslator);
  const displayScope = localizeTimePresentation(scope, presentationTranslator);
  switch (node.type) {
    case 'field': {
      const bindingKey =
        asTrimmedString(metadata.bindingKey) ||
        asTrimmedString(metadata.binding) ||
        asTrimmedString(metadata.key) ||
        asTrimmedString(metadata.path);
      const boundValue = resolveFieldPreviewValue({
        invoice: displayData,
        bindingKey,
        format: metadata.format,
        locale,
        dateFormat,
        scope: displayScope,
        displayFormat:
          metadata.displayFormat === 'single-line' ||
          metadata.displayFormat === 'multiline' ||
          metadata.displayFormat === 'raw'
            ? metadata.displayFormat
            : undefined,
      });
      if (boundValue.text) {
        return {
          content: boundValue.multiline ? (
            <span className="whitespace-pre-line break-words">{boundValue.text}</span>
          ) : (
            boundValue.text
          ),
          singleLine: !boundValue.multiline,
        };
      }
      const preview = resolveFieldPreviewScaffold(node, previewData?.currencyCode ?? 'USD', dateFormat, t);
      if (preview.isPlaceholder) {
        return {
          content: renderPlaceholderPreview(preview.text),
          isPlaceholder: true,
          singleLine: true,
        };
      }
      return {
        content: preview.text,
        singleLine: true,
      };
    }
    case 'label': {
      const preview = resolveLabelPreviewScaffold(node, t);
      if (preview.isPlaceholder) {
        return {
          content: renderPlaceholderPreview(preview.text),
          isPlaceholder: true,
          singleLine: true,
        };
      }
      return {
        content: preview.text,
        singleLine: true,
      };
    }
    case 'richText':
    case 'text': {
      const authoredText =
        asTrimmedString(metadata.text) ||
        asTrimmedString(metadata.label) ||
        asTrimmedString(metadata.content);
      const expression = metadata.astContentExpression;
      const text = isNodeTextTranslatable(node) && isTranslatableRef(expression)
        ? presentationTranslator?.(expression.i18nKey, { defaultValue: expression.defaultValue }) ?? expression.defaultValue
        : authoredText;
      const content = text.length > 0 ? text.slice(0, 140) : '';

      // Check for interpolation variables {{var}}
      const parts = content.split(/(\{\{.*?\}\})/g);
      if (parts.length === 1) {
        if (content.length === 0) {
          return {
            content: renderPlaceholderPreview(t?.('designer.canvas.emptyText', { defaultValue: 'Text' }) ?? 'Text'),
            isPlaceholder: true,
          };
        }
        if (isNodeTextTranslatable(node)) {
          return {
            content: (
              <span>
                <TranslatableMark t={t} />
                {content}
              </span>
            ),
          };
        }
        return { content };
      }

      return {
        content: (
          <span>
            {parts.map((part, index) => {
              if (part.startsWith('{{') && part.endsWith('}}')) {
                const tokenPath = part.replace(/^\{\{\s*|\s*\}\}$/g, '').trim();
                const interpolatedValue = resolveTextInterpolationValue(displayData, tokenPath, displayScope);
                if (interpolatedValue !== null) {
                  return (
                    <span key={index} className="text-slate-800">
                      {interpolatedValue}
                    </span>
                  );
                }
                return (
                  <span
                    key={index}
                    className="text-blue-600 bg-blue-50 px-1 rounded font-mono text-[10px] mx-0.5 border border-blue-100"
                  >
                    {part}
                  </span>
                );
              }
              return part;
            })}
          </span>
        ),
      };
    }
    case 'subtotal':
    case 'tax':
    case 'discount':
    case 'custom-total': {
      const totalsRow = resolveTotalsRowPreviewModel(node, previewData, locale, t);
      const labelInlineStyle = resolveLabelInlineStyle(metadata);
      return {
        content: (
          <div className="flex h-full flex-col justify-between gap-fact">
            <div
              className={clsx(
                'flex min-h-[14px] items-baseline justify-between gap-toolbar',
                totalsRow.isGrandTotal && ['border-t pt-1', INVOICE_BORDER_COLOR_CLASS]
              )}
            >
              <span
                className={clsx(
                  'min-w-0 truncate',
                  totalsRow.isGrandTotal ? 'text-[11px] font-semibold text-slate-800' : 'text-[11px] font-medium text-slate-600'
                )}
                style={labelInlineStyle}
                title={totalsRow.label}
              >
                {isNodeLabelTranslatable(node) && <TranslatableMark t={t} />}
                {totalsRow.label}
              </span>
              <span
                className={clsx(
                  'shrink-0 text-right tabular-nums',
                  totalsRow.isGrandTotal ? 'text-[12px] font-bold text-slate-900' : 'text-[11px] font-semibold text-slate-700'
                )}
                title={totalsRow.previewValue}
              >
                {totalsRow.previewValue}
              </span>
            </div>
            <div
              className={clsx(
                'truncate text-[10px] font-mono',
                totalsRow.isGrandTotal ? 'text-slate-500' : 'text-slate-400'
              )}
              title={totalsRow.bindingKey}
            >
              {`{${totalsRow.bindingKey}}`}
            </div>
          </div>
        ),
      };
    }
    case 'table':
    case 'dynamic-table': {
      const fillHeight = inferHeightMode(getNodeStyle(node)) === 'fixed';
      return {
        content: renderTablePreview(metadata, previewData, { fillHeight, t, ast, locale, dateFormat, scope, presentationTranslator }),
      };
    }
    case 'action-button':
      return { content: metadata.label ? `${t?.('designer.canvas.buttonLabel', { defaultValue: 'Button' }) ?? 'Button'}: ${metadata.label}` : (t?.('designer.canvas.buttonLabel', { defaultValue: 'Button' }) ?? 'Button') };
    case 'signature':
      return { content: metadata.signerLabel ? `${t?.('designer.canvas.signatureLabel', { defaultValue: 'Signature' }) ?? 'Signature'} · ${metadata.signerLabel}` : (t?.('designer.canvas.signatureLabel', { defaultValue: 'Signature' }) ?? 'Signature') };
    case 'attachment-list':
      return { content: metadata.title ? `${t?.('designer.canvas.attachmentsLabel', { defaultValue: 'Attachments' }) ?? 'Attachments'}: ${metadata.title}` : (t?.('designer.canvas.attachmentsLabel', { defaultValue: 'Attachments' }) ?? 'Attachments') };
    case 'totals':
      return { content: renderTotalsRowsPreview(metadata, previewData, ast, t, locale, presentationTranslator) };
    case 'divider':
      return { content: <div className={clsx('w-full border-t my-1', INVOICE_BORDER_COLOR_CLASS)} /> };
	    case 'spacer':
	      return {
	        content: (
	          <div className="w-full h-full flex items-center justify-center text-[10px] text-slate-300 dark:text-slate-600 bg-slate-50/50 dark:bg-slate-800/50 border border-dashed border-slate-200 dark:border-slate-700">
	            {t?.('designer.canvas.spacerLabel', { defaultValue: 'Spacer' }) ?? 'Spacer'}
	          </div>
	        ),
	      };
	    case 'page-break':
	      // Canvas-only: the document gets a bare forced break, so the band has to
	      // be drawn here for the layout to read as pages rather than one flow.
	      return {
	        content: (
	          <div
	            className="w-full h-full flex items-center justify-center gap-toolbar text-[10px] font-semibold uppercase tracking-wide text-[rgb(var(--color-text-400))] dark:text-[rgb(var(--color-text-500))]"
	            data-automation-id="designer-canvas-page-break"
	          >
	            <span aria-hidden className={clsx('h-0 flex-1 border-t border-dashed', INVOICE_BORDER_COLOR_CLASS)} />
	            <span className="whitespace-nowrap">
	              {t?.('designer.canvas.pageBreakLabel', { defaultValue: 'Page break' }) ?? 'Page break'}
	            </span>
	            <span aria-hidden className={clsx('h-0 flex-1 border-t border-dashed', INVOICE_BORDER_COLOR_CLASS)} />
	          </div>
	        ),
	      };
	    case 'container':
	      return { content: null }; // Container renders children directly
      case 'barcode': {
        const symbology = metadata.symbology === 'code128' ? 'code128' : 'qr';
        const valueText = asTrimmedString(metadata.value);
        return {
          content: (
            <div
              className="w-full h-full min-h-[48px] flex flex-col items-center justify-center gap-0.5 text-[10px] text-slate-500 dark:text-slate-400 bg-slate-50/50 dark:bg-slate-800/50 border border-dashed border-slate-300 dark:border-slate-600"
              data-barcode-symbology={symbology}
            >
              <span className="font-semibold">
                {symbology === 'qr'
                  ? (t?.('designer.blocks.qr.label', { defaultValue: 'QR code' }) ?? 'QR code')
                  : (t?.('designer.blocks.code128.label', { defaultValue: 'Code 128' }) ?? 'Code 128')}
              </span>
              {valueText ? <span className="max-w-full truncate px-1">{valueText}</span> : null}
            </div>
          ),
        };
      }
      case 'image':
      case 'logo': {
        const boundToLogo = metadata.srcBinding === 'tenantLogo';
        const boundLogoSrc = boundToLogo
          ? ['tenantClient.logoUrl', 'tenantClient.logo_url', 'tenant.logo_url']
              .map((path) => asTrimmedString(resolveInvoiceBindingRawValue(previewData, path)))
              .find((candidate) => candidate.length > 0) ?? ''
          : '';
        const src = boundToLogo ? boundLogoSrc : asTrimmedString(metadata.src) || asTrimmedString(metadata.url) || '';
        const alt = typeof metadata.alt === 'string' ? metadata.alt : '';
        const fallbackFit =
          metadata.fitMode === 'contain' || metadata.fitMode === 'cover' || metadata.fitMode === 'fill'
            ? metadata.fitMode
            : metadata.fit === 'contain' || metadata.fit === 'cover' || metadata.fit === 'fill'
              ? metadata.fit
              : 'contain';
        const objectFit = getNodeStyle(node)?.objectFit ?? fallbackFit;
        const objectPosition = getNodeStyle(node)?.objectPosition;

        if (!src) {
          const label = boundToLogo
            ? (t?.('designer.canvas.companyLogo', { defaultValue: 'Company logo' }) ?? 'Company logo')
            : node.type === 'logo'
              ? (t?.('designer.blocks.logo.label', { defaultValue: 'Logo' }) ?? 'Logo')
              : (t?.('designer.blocks.image.label', { defaultValue: 'Image' }) ?? 'Image');
          return {
            content: (
              <div className="w-full h-full min-h-[48px] flex items-center justify-center text-[10px] text-slate-400 dark:text-slate-500 bg-slate-50/50 dark:bg-slate-800/50 border border-dashed border-slate-200 dark:border-slate-700">
                {label}
              </div>
            ),
          };
        }

        return {
          content: (
            <img
              src={src}
              alt={alt}
              style={{
                width: '100%',
                height: '100%',
                objectFit,
                objectPosition,
                display: 'block',
              }}
            />
          ),
        };
      }
	    default:
	      return { content: `${t?.('designer.canvas.placeholderContent', { defaultValue: 'Placeholder content' }) ?? 'Placeholder content'} · ${node.size.width.toFixed(0)}×${node.size.height.toFixed(0)}` };
	  }
	};

const CanvasNodeInner: React.FC<CanvasNodeProps & { dnd: CanvasNodeDnd }> = ({
  node,
  parentUsesFlowLayout,
  isSelected,
  isReferenceNode,
  isConstraintCounterpart,
  isInSelectionContext,
  hasActiveSelection,
  isDragActive,
  draggingNodeId,
  forcedDropTarget,
  onSelect,
  onTextEdit,
  renderChildren,
  childExtents,
  readOnly,
  previewData,
  applySelectionDeemphasis,
  dnd,
}) => {
  const { t } = useTranslation('msp/invoicing');
  const { attributes, listeners, setNodeRef, transform, transition } = dnd;
  // The block being moved (which may be the selected container rather than the block pressed).
  const isDragging = draggingNodeId === node.id;
  const [isEditingText, setIsEditingText] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isContainer = node.allowedChildren.length > 0;

  const inferredWidth =
    isContainer && childExtents && Number.isFinite(childExtents.maxRight)
      ? Math.max(node.size.width, childExtents.maxRight - node.position.x)
      : node.size.width;
  const inferredHeight =
    isContainer && childExtents && Number.isFinite(childExtents.maxBottom)
      ? Math.max(node.size.height, childExtents.maxBottom - node.position.y)
      : node.size.height;
  const resolvedBoxStyle = resolveNodeBoxStyle(getNodeStyle(node));
  const resolvedWidth = resolvedBoxStyle.width;
  const resolvedHeight = resolvedBoxStyle.height;
  const isFlowPositioning = parentUsesFlowLayout;
  const metadata = getNodeMetadata(node);
  const astImported = metadata.__astImported === true;
  const astHadWidth = metadata.__astHadWidth === true;
  const astHadHeight = metadata.__astHadHeight === true;
  const allowInferredFlowMinWidth = !astImported || astHadWidth;
  const allowInferredFlowMinHeight = !astImported || astHadHeight;
  const isMediaNode = node.type === 'image' || node.type === 'logo' || node.type === 'barcode';
  const mediaFrameSize = isMediaNode ? resolveMediaFrameSize(resolvedBoxStyle) : {};
  const resolvedMediaWidth = mediaFrameSize.width;
  const resolvedMediaHeight = mediaFrameSize.height;
  // Strip visual styles (backgroundColor, color, border) from resolved AST inline styles
  // so that Tailwind dark-mode classes on the canvas node can take effect.
  const { backgroundColor: authoredBackground, color: _fg, border: authoredBorder, ...layoutBoxStyle } = resolvedBoxStyle;
  // Authored backgrounds and borders paint on the light page exactly as printed
  // (see AUTHORED_SURFACE_CSS); dark mode keeps the designer's own surface.
  const authoredSurfaceVars: Record<string, string> = {
    ...(authoredBackground ? { '--designer-authored-bg': String(authoredBackground) } : {}),
    ...(authoredBorder ? { '--designer-authored-border': String(authoredBorder) } : {}),
  };
  const nodeStyle: React.CSSProperties = {
    ...layoutBoxStyle,
    ...authoredSurfaceVars,
    // Keep box sizing stable when we apply padding/borders via Tailwind classes.
    boxSizing: 'border-box',
    // In flow layouts (flex/grid), do not force a fixed width/height from legacy node.size.
    // Instead, treat the authored size as a minimum box size so flex/grid can stretch items naturally.
    width: isFlowPositioning ? (resolvedWidth ?? resolvedMediaWidth) : (resolvedWidth ?? resolvedMediaWidth ?? inferredWidth),
    height: isFlowPositioning ? (resolvedHeight ?? resolvedMediaHeight) : (resolvedHeight ?? resolvedMediaHeight ?? inferredHeight),
    minWidth:
      isFlowPositioning
        ? (resolvedBoxStyle.minWidth ??
          (resolvedWidth || resolvedMediaWidth ? undefined : allowInferredFlowMinWidth ? inferredWidth : undefined))
        : resolvedBoxStyle.minWidth,
    minHeight:
      isFlowPositioning
        ? (resolvedBoxStyle.minHeight ??
          (resolvedHeight || resolvedMediaHeight ? undefined : allowInferredFlowMinHeight ? inferredHeight : undefined))
        : resolvedBoxStyle.minHeight,
    top: isFlowPositioning ? undefined : node.position.y,
    left: isFlowPositioning ? undefined : node.position.x,
    position: isFlowPositioning ? undefined : 'absolute',
    transform: transform && !isDragging ? CSS.Transform.toString(transform) : undefined,
    transition,
    zIndex: isDragging ? 40 : isSelected ? 30 : 10,
    ...(isMediaNode && !isContainer
      ? {
          overflow: 'hidden',
        }
      : {}),
  };
  const shouldDeemphasize = shouldDeemphasizeNode(hasActiveSelection, isInSelectionContext, isDragging);
  // One hovered block across the canvas (the deepest under the pointer), so a badge
  // never lingers on a container the pointer already left.
  const isHovered = useInvoiceDesignerStore((state) => state.hoverNodeId === node.id);
  const setHoverNode = useInvoiceDesignerStore((state) => state.setHoverNode);
  const insertionMarker = React.useContext(InsertionMarkerContext);
  const markerSide = !insertionMarker
    ? null
    : insertionMarker.afterNodeId === node.id
      ? 'after'
      : insertionMarker.beforeNodeId === node.id
        ? 'before'
        : null;
  const typography = resolveAuthoredTypography(getNodeStyle(node));
  const isTotalsRow = isTotalsRowType(node.type);
  const isLabelNode = node.type === 'label';
  const isTextNode = node.type === 'text' || node.type === 'richText';
  const isFieldNode = node.type === 'field';
  const fieldDisplayLabel = isFieldNode ? asTrimmedString(metadata.label) : '';
  const isFieldLabelTranslatable = isFieldNode && isNodeLabelTranslatable(node);
  const labelInlineStyle = isFieldNode ? resolveLabelInlineStyle(metadata) : undefined;
  const labelWeightClass = FONT_WEIGHT_CLASS[
    resolveFontWeightStyle(metadata.fontWeight ?? metadata.labelFontWeight, 'semibold')
  ];
  const sectionBorderStyle = node.type === 'section' ? resolveSectionBorderStyle(metadata) : 'light';
  const fieldBorderStyle = isFieldNode ? resolveFieldBorderStyle(metadata) : 'box';
  const sectionContainerClasses =
    node.type === 'section'
      ? clsx('bg-blue-100/45 dark:bg-blue-900/20', resolveSectionBorderClasses(sectionBorderStyle))
      : 'border bg-blue-50/40 dark:bg-blue-900/15 border-blue-200 dark:border-blue-800 border-dashed';
  const fieldSurfaceClasses = resolveFieldBorderClasses(fieldBorderStyle);
  const isInlineFieldLike = isFieldNode || isLabelNode;
  const isCompactLeaf = isTotalsRow || isInlineFieldLike || isTextNode;
  const startsNewPage = getNodeStyle(node)?.breakBefore === 'page';
  // Nested containers share a top-left corner, so labelling every block at once stacks
  // the badges into an unreadable pile: only the hovered block and the selected one
  // (whose badge is its drag grip) are labelled.
  const showOverlayNodeBadge = !readOnly && (isHovered || isSelected) && !isDragActive;
  const hasNoChildren = isContainer && node.children.length === 0;


  const draggablePointerDown = listeners?.onPointerDown;
  const canvasAst = React.useContext(CanvasAstContext);
  const documentPreview = React.useContext(CanvasDocumentPreviewContext);
  // The tenant's country, from the MSP layout. The canvas is the one preview
  // with no server round-trip, so it reads the same format the PDF resolves.
  const dateFormat = useDateFormat();
  const previewContent = useMemo(() => getPreviewContent(node, previewData ?? documentPreview.data, t, canvasAst, documentPreview.locale, resolveCanvasRowScope(previewData ?? documentPreview.data, canvasAst, node.id), (key, options) => documentPreview.presentationLabels?.[key] ?? options.defaultValue, dateFormat), [node, previewData, t, canvasAst, documentPreview, dateFormat]);
  const fieldNodeStyle = isFieldNode ? getNodeStyle(node) : undefined;
  const fieldLayoutStyle = isFieldNode
    ? {
        justifyContent: fieldNodeStyle?.justifyContent ?? 'space-between',
        alignItems: fieldNodeStyle?.alignItems ?? (previewContent.singleLine ? 'center' : 'flex-start'),
        gap: fieldNodeStyle?.gap,
      }
    : undefined;
  const pointerDownPositionRef = useRef<{ x: number; y: number } | null>(null);
  const pointerDownSelectedRef = useRef(false);
  const pointerMovedRef = useRef(false);
  // Pressing inside the selected container keeps it selected (a drag moves the
  // container); the block under the pointer is selected on release instead.
  const deferredSelectRef = useRef(false);

  const handlePointerDown: React.PointerEventHandler<HTMLDivElement> = (event) => {
    event.stopPropagation();
    if (readOnly) {
      return;
    }
    pointerDownPositionRef.current = { x: event.clientX, y: event.clientY };
    pointerDownSelectedRef.current = isSelected;
    pointerMovedRef.current = false;
    deferredSelectRef.current = !isSelected && isInsideSelectedContainer(node.id);
    if (!deferredSelectRef.current) {
      onSelect(node.id);
    }
    draggablePointerDown?.(event);
  };

  const handlePointerMove: React.PointerEventHandler<HTMLDivElement> = (event) => {
    if (readOnly) {
      return;
    }
    if (pointerMovedRef.current) {
      return;
    }
    pointerMovedRef.current = hasMovedBeyondThreshold(pointerDownPositionRef.current, {
      x: event.clientX,
      y: event.clientY,
    });
  };

  const handlePointerUp: React.PointerEventHandler<HTMLDivElement> = (event) => {
    if (readOnly) {
      return;
    }
    if (!pointerMovedRef.current) {
      pointerMovedRef.current = hasMovedBeyondThreshold(pointerDownPositionRef.current, {
        x: event.clientX,
        y: event.clientY,
      });
    }
  };

  const handlePointerCancel: React.PointerEventHandler<HTMLDivElement> = () => {
    pointerDownPositionRef.current = null;
    pointerDownSelectedRef.current = false;
    pointerMovedRef.current = false;
  };

  const handleNodeClick: React.MouseEventHandler<HTMLDivElement> = (event) => {
    event.stopPropagation();
    if (readOnly) {
      return;
    }
    // Clicking the selected block keeps it selected (click empty canvas to deselect).
    const selectOnRelease = deferredSelectRef.current && !pointerMovedRef.current;
    pointerDownPositionRef.current = null;
    pointerDownSelectedRef.current = false;
    pointerMovedRef.current = false;
    deferredSelectRef.current = false;
    if (selectOnRelease) {
      onSelect(node.id);
    }
  };

  const handleDoubleClick: React.MouseEventHandler<HTMLDivElement> = (event) => {
    if (readOnly || !isTextNode || !onTextEdit) {
      return;
    }
    event.stopPropagation();
    setIsEditingText(true);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.select();
    });
  };

  const handleTextEditBlur = () => {
    if (!textareaRef.current || !onTextEdit) {
      return;
    }
    onTextEdit(node.id, textareaRef.current.value, true);
    setIsEditingText(false);
  };

  const handleTextEditKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      setIsEditingText(false);
    }
  };

  return (
    <div
      ref={setNodeRef}
      style={nodeStyle}
      data-automation-id={`designer-canvas-node-${node.id}`}
      {...{ [DESIGNER_NODE_ID_ATTRIBUTE]: node.id }}
      className={clsx(
        'relative select-none transition-[opacity,box-shadow,border-color,background-color] duration-150',
        authoredBackground && 'designer-authored-bg',
        authoredBorder && 'designer-authored-border',
        isLabelNode
          ? 'rounded-sm border border-transparent bg-transparent shadow-none'
          : [
              'rounded-md',
              isContainer ? sectionContainerClasses : `border bg-white dark:bg-slate-800 shadow-sm ${INVOICE_BORDER_COLOR_CLASS}`,
            ],
        isSelected &&
          (isLabelNode
            ? 'ring-2 ring-primary-500/70 shadow-[0_0_0_2px_rgb(var(--color-primary-500)/0.15)]'
            : 'ring-2 ring-primary-500 shadow-[0_0_0_3px_rgb(var(--color-primary-500)/0.2)] border-primary-500'),
        !isSelected &&
          isReferenceNode &&
          'ring-2 ring-amber-500 shadow-[0_0_0_2px_rgba(245,158,11,0.2)]',
        !isSelected &&
          isConstraintCounterpart &&
          'ring-2 ring-cyan-500 shadow-[0_0_0_2px_rgba(6,182,212,0.2)]',
        forcedDropTarget === node.id && 'ring-2 ring-emerald-500 shadow-[0_0_0_2px_rgba(16,185,129,0.2)]',
        shouldDeemphasize && applySelectionDeemphasis && 'opacity-85',
        isDragging && 'opacity-80'
      )}
      {...(readOnly ? {} : listeners)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onPointerOver={(event) => {
        event.stopPropagation();
        setHoverNode(node.id);
      }}
      onPointerOut={(event) => {
        event.stopPropagation();
        if (useInvoiceDesignerStore.getState().hoverNodeId === node.id) setHoverNode(null);
      }}
      onClick={handleNodeClick}
      onDoubleClick={handleDoubleClick}
      {...(readOnly ? {} : attributes)}
    >
      {node.type === 'divider' && !readOnly && (
        // A divider is a hairline; give the pointer a few px either side to grab it by.
        <span aria-hidden className="absolute -inset-1.5" />
      )}
      {startsNewPage && (
        // Canvas-only marker so a block that opens a page reads as one; the
        // document itself carries nothing but the break-before declaration.
        <div
          aria-hidden
          data-automation-id="designer-canvas-page-break-before"
          title={t('designer.canvas.pageBreakBefore', { defaultValue: 'Starts on a new page' })}
          className="pointer-events-none absolute -top-1 left-0 right-0 z-20 border-t-2 border-dashed border-primary-400"
        />
      )}
      {markerSide && (
        <div
          aria-hidden
          data-automation-id="designer-canvas-insertion-marker"
          title={t('designer.canvas.insertionMarker', { defaultValue: 'The next block you add goes here' })}
          className={clsx(
            'pointer-events-none absolute z-30 rounded-full bg-primary-500',
            insertionMarker?.horizontal
              ? ['top-0 bottom-0 w-1', markerSide === 'after' ? '-right-1.5' : '-left-1.5']
              : ['left-0 right-0 h-1', markerSide === 'after' ? '-bottom-1.5' : '-top-1.5']
          )}
        />
      )}
      {showOverlayNodeBadge && (
        <div
          className={clsx(
            'absolute left-0 -top-5 z-40 flex max-w-full items-center gap-1.5 rounded px-2 py-0.5 text-[10px] tracking-wide text-white whitespace-nowrap cursor-grab',
            isSelected ? 'bg-primary-600' : 'bg-slate-900/85'
          )}
          title={t('designer.canvas.badgeDragHint', { defaultValue: 'Drag to move this block' })}
          data-automation-id="designer-canvas-node-badge"
        >
          <span className="truncate">{getNodeName(node)} · {t(`designer.blocks.${node.type}.label`, { defaultValue: node.type })}</span>
        </div>
      )}
      {isContainer ? (
        <div className="relative w-full h-full">
          <div
            className="relative w-full h-full"
            style={resolveContainerLayoutStyle(getNodeLayout(node))}
          >
            {renderChildren(node.id)}
            {hasNoChildren && !readOnly && (
              <div
                className={clsx(
                  'flex min-h-[48px] min-w-[120px] flex-1 items-center justify-center rounded border border-dashed px-2 text-center text-[11px]',
                  insertionMarker?.emptyContainerId === node.id
                    ? 'border-primary-500 text-primary-600 dark:text-primary-300'
                    : 'border-slate-300 dark:border-slate-600 text-slate-400 dark:text-slate-500'
                )}
                data-automation-id="designer-canvas-empty-container"
              >
                {t('designer.canvas.emptyContainer', { defaultValue: 'Empty — select it and add blocks from the left panel' })}
              </div>
            )}
          </div>
        </div>
      ) : (
        isCompactLeaf ? (
          isFieldNode ? (
            <div
              className={clsx(
                'h-full text-[11px] text-slate-500 gap-1.5',
                fieldSurfaceClasses,
                previewContent.singleLine ? 'whitespace-nowrap overflow-hidden' : 'items-start',
                previewContent.isPlaceholder && 'text-slate-400'
              )}
              style={fieldLayoutStyle}
            >
              {fieldDisplayLabel && (
                <span
                  className="shrink-0 truncate text-[10px] font-medium text-slate-500"
                  style={labelInlineStyle}
                  title={fieldDisplayLabel}
                >
                  {isFieldLabelTranslatable && <TranslatableMark t={t} />}
                  {fieldDisplayLabel}:
                </span>
              )}
              <span
                className={clsx(
                  'min-w-0',
                  previewContent.singleLine ? 'truncate' : 'whitespace-pre-line break-words',
                  typography.hasColor && AUTHORED_COLOR_CLASS
                )}
                style={typography.style}
              >
                {previewContent.content}
              </span>
            </div>
          ) : (
            <div
              className={clsx(
                'h-full',
                !typography.hasSize && 'text-[11px]',
                typography.hasColor ? AUTHORED_COLOR_CLASS : 'text-slate-500',
                isLabelNode
                  ? clsx('px-1 py-0.5 flex items-center bg-transparent', !typography.hasColor && 'text-slate-700', labelWeightClass)
                  : isTotalsRow
                    ? 'p-1.5 whitespace-pre-wrap'
                    : isTextNode
                      ? clsx('px-1 py-0.5 whitespace-pre-wrap bg-transparent', !typography.hasColor && 'text-slate-700 dark:text-slate-200')
                    : fieldSurfaceClasses,
                previewContent.singleLine && 'whitespace-nowrap overflow-hidden',
                previewContent.isPlaceholder && (isLabelNode ? 'text-slate-400 font-normal italic' : 'text-slate-400')
              )}
              style={typography.style}
            >
              {previewContent.content}
            </div>
          )
        ) : (
          <>
	            <div
	              style={node.type === 'totals' ? typography.style : undefined}
	              className={clsx(
	                !(node.type === 'totals' && typography.hasSize) && 'text-[11px]',
	                node.type === 'totals' && typography.hasColor ? AUTHORED_COLOR_CLASS : 'text-slate-500',
	                node.type === 'divider'
	                  ? 'p-0 flex items-center justify-center h-[14px]'
	                  : isMediaNode
	                    ? 'p-0 h-full overflow-hidden'
	                    : 'p-2 whitespace-pre-wrap',
	                (node.type === 'spacer' || node.type === 'page-break') && 'h-full p-0',
	                previewContent.singleLine && 'whitespace-nowrap overflow-hidden',
	                previewContent.isPlaceholder && 'text-slate-400'
	              )}
	            >
              {previewContent.content}
            </div>
          </>
        )
      )}
      {isEditingText && isTextNode && (
        <textarea
          ref={textareaRef}
          className="absolute inset-0 z-30 w-full h-full resize-none border-2 border-primary-500 rounded bg-white dark:bg-[rgb(var(--color-card))] px-2 py-1 text-sm text-slate-700 dark:text-slate-200 whitespace-pre-wrap focus:outline-none"
          defaultValue={asTrimmedString(metadata.text) || asTrimmedString(metadata.label) || asTrimmedString(metadata.content) || ''}
          onBlur={handleTextEditBlur}
          onKeyDown={(event) => {
            event.stopPropagation();
            handleTextEditKeyDown(event);
          }}
          onKeyUp={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        />
      )}
    </div>
  );
};

const FlowCanvasNode: React.FC<CanvasNodeProps> = (props) => {
  const { node, readOnly } = props;
  // Blocks stay put while dragging; the drop preview shows where one will land.
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: node.id,
    disabled: readOnly,
    data: {
      dragKind: 'node',
      nodeId: node.id,
      layoutKind: 'flow',
    },
  });

  return (
    <CanvasNodeInner
      {...props}
      dnd={{
        attributes,
        listeners,
        setNodeRef,
        transform: null,
        transition: undefined,
        isDragging,
      }}
    />
  );
};

const AbsoluteCanvasNode: React.FC<CanvasNodeProps> = (props) => {
  const { node, readOnly } = props;
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: node.id,
    disabled: readOnly,
    data: {
      dragKind: 'node',
      nodeId: node.id,
      layoutKind: 'absolute',
    },
  });

  return (
    <CanvasNodeInner
      {...props}
      dnd={{
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition: undefined,
        isDragging,
      }}
    />
  );
};

const CanvasNode: React.FC<CanvasNodeProps> = (props) =>
  props.parentUsesFlowLayout ? <FlowCanvasNode {...props} /> : <AbsoluteCanvasNode {...props} />;

export const DesignCanvas: React.FC<DesignCanvasProps> = ({
  nodes,
  selectedNodeId,
  activeReferenceNodeId = null,
  constrainedCounterpartNodeIds = new Set<string>(),
  showGuides,
  showRulers,
  gridSize,
  canvasScale,
  snapToGrid,
  guides,
  isDragActive,
  draggingNodeId = null,
  forcedDropTarget,
  droppableId,
  onPointerLocationChange,
  onNodeSelect,
  onResize,
  onResetSize = () => {},
  onTextEdit,
  readOnly = false,
  previewData = null,
}) => {
  const exportWorkspace = useInvoiceDesignerStore((state) => state.exportWorkspace);
  const insertPlacement = useInvoiceDesignerStore((state) => state.insertPlacement);
  const insertionMarker = useMemo<InsertionMarker | null>(() => {
    if (readOnly || !selectedNodeId) return null;
    // A text block stands in for "a block": it fits everywhere a block can go.
    const target = resolveInsertionTarget(nodes, selectedNodeId, 'text', insertPlacement);
    const parent = target ? nodes.find((node) => node.id === target.parentId) : undefined;
    if (!target || !parent) return null;
    const parentLayout = getNodeLayout(parent);
    return {
      afterNodeId: target.index > 0 ? parent.children[target.index - 1] ?? null : null,
      beforeNodeId: target.index === 0 ? parent.children[0] ?? null : null,
      emptyContainerId: parent.children.length === 0 ? parent.id : null,
      horizontal: parentLayout?.display === 'flex' && parentLayout.flexDirection === 'row',
    };
  }, [insertPlacement, nodes, readOnly, selectedNodeId]);
  const transforms = useInvoiceDesignerStore((state) => state.transforms);
  const canvasAst = useMemo(() => {
    try {
      return exportWorkspaceToTemplateAst({
        ...exportWorkspace(),
        rootId: nodes.find((node) => node.type === 'document' || node.parentId === null)?.id ?? '',
        nodesById: snapshotWorkspaceNodesById(nodes),
      });
    } catch { return null; }
  }, [nodes, transforms, exportWorkspace]);
  const { t, i18n } = useTranslation('msp/invoicing');
  const artboardRef = useRef<HTMLDivElement>(null);
  const [artboardElement, setArtboardElement] = useState<HTMLDivElement | null>(null);
  const [selectedFrame, setSelectedFrame] = useState<Frame | null>(null);
  const { locale: canvasLocale } = React.useContext(CanvasDocumentPreviewContext);
  const canvasLocaleLabel = useMemo(() => {
    if (!canvasLocale || canvasLocale.toLowerCase().startsWith('en')) return null;
    try {
      return new Intl.DisplayNames([i18n.language || 'en'], { type: 'language' }).of(canvasLocale) ?? canvasLocale;
    } catch {
      return canvasLocale;
    }
  }, [canvasLocale, i18n.language]);
  const documentNode = useMemo(
    () => nodes.find((node) => node.type === 'document') ?? nodes.find((node) => node.parentId === null),
    [nodes]
  );
  const defaultPageNode = useMemo(
    () =>
      (documentNode
        ? nodes.find((node) => node.type === 'page' && node.parentId === documentNode.id)
        : undefined) ?? nodes.find((node) => node.type === 'page'),
    [nodes, documentNode?.id]
  );
  // Prefer page/document roots, but tolerate malformed parent links from imported snapshots.
  const rootDropMeta = defaultPageNode ?? documentNode ?? nodes.find((node) => node.parentId === null);
  const { setNodeRef: setDroppableNodeRef } = useDroppable({
    id: droppableId,
    data: rootDropMeta
      ? {
          nodeId: rootDropMeta.id,
          nodeType: rootDropMeta.type,
          allowedChildren: rootDropMeta.allowedChildren,
        }
      : undefined,
  });
  const setArtboardNodeRef = useCallback(
    (node: HTMLDivElement | null) => {
      setDroppableNodeRef(node);
      setArtboardElement(node);
      artboardRef.current = node;
    },
    [setDroppableNodeRef]
  );

  const backgroundStyle = useMemo<React.CSSProperties>(() => ({
    backgroundSize: `${gridSize * canvasScale}px ${gridSize * canvasScale}px`,
    backgroundImage: `linear-gradient(to right, ${GRID_COLOR} 1px, transparent 1px), linear-gradient(to bottom, ${GRID_COLOR} 1px, transparent 1px)`,
  }), [gridSize, canvasScale]);

  const nodesById = useMemo(() => new Map(nodes.map((node) => [node.id, node] as const)), [nodes]);

  const childrenMap = useMemo(() => {
    const map = new Map<string, DesignerNode[]>();
    // Prefer authored order (children) when the parent uses flow layout (flex/grid).
    nodes.forEach((parent) => {
      const parentLayout = getNodeLayout(parent);
      const parentUsesFlowLayout = parentLayout?.display === 'flex' || parentLayout?.display === 'grid';
      if (!parentUsesFlowLayout) return;
      if (!parent.children.length) return;

      const ordered = parent.children
        .map((childId) => nodesById.get(childId))
        .filter((node): node is DesignerNode => Boolean(node));

      map.set(parent.id, ordered);
    });

    // Legacy fallback: collect children by parentId and sort by canvas position.
    nodes.forEach((node) => {
      if (!node.parentId) return;
      const parent = nodesById.get(node.parentId);
      const parentLayout = parent ? getNodeLayout(parent) : undefined;
      const parentUsesFlowLayout = parentLayout?.display === 'flex' || parentLayout?.display === 'grid';
      if (parentUsesFlowLayout) return;
      if (!map.has(node.parentId)) {
        map.set(node.parentId, []);
      }
      map.get(node.parentId)!.push(node);
    });
    map.forEach((list, parentId) => {
      const parent = nodesById.get(parentId);
      const parentLayout = parent ? getNodeLayout(parent) : undefined;
      const parentUsesFlowLayout = parentLayout?.display === 'flex' || parentLayout?.display === 'grid';
      if (parentUsesFlowLayout) return;
      list.sort((a, b) => (a.position.y - b.position.y) || (a.position.x - b.position.x));
    });
    return map;
  }, [nodes, nodesById]);

  const childExtentsMap = useMemo(() => {
    const map = new Map<string, { maxRight: number; maxBottom: number }>();
    nodes.forEach((node) => {
      if (!node.parentId) return;
      const existing = map.get(node.parentId) ?? { maxRight: Number.NEGATIVE_INFINITY, maxBottom: Number.NEGATIVE_INFINITY };
      const nodeRight = node.position.x + node.size.width;
      const nodeBottom = node.position.y + node.size.height;
      map.set(node.parentId, {
        maxRight: Math.max(existing.maxRight, nodeRight),
        maxBottom: Math.max(existing.maxBottom, nodeBottom),
      });
    });
    return map;
  }, [nodes]);

  const hasActiveRenderableSelection = useMemo(
    () => (readOnly ? false : hasRenderableActiveSelection(nodes, selectedNodeId)),
    [nodes, readOnly, selectedNodeId]
  );
  const selectionContextNodeIds = useMemo(
    () => (readOnly ? new Set<string>() : collectSelectionContextNodeIds(nodes, selectedNodeId)),
    [nodes, readOnly, selectedNodeId]
  );

  const renderNodeTree = useCallback((parentId: string) => {
    const children = childrenMap.get(parentId) ?? [];
    const parent = nodesById.get(parentId);
    const parentLayout = parent ? getNodeLayout(parent) : undefined;
    const parentUsesFlowLayout = parentLayout?.display === 'flex' || parentLayout?.display === 'grid';
    const renderedChildren = children
      .filter((node) => node.type !== 'document' && node.type !== 'page')
      .map((node) => (
        <CanvasNode
          key={`${node.id}-${(node as any)._version || 0}`}
          node={node}
          parentUsesFlowLayout={parentUsesFlowLayout}
          isSelected={selectedNodeId === node.id}
          isReferenceNode={activeReferenceNodeId === node.id}
          isConstraintCounterpart={constrainedCounterpartNodeIds.has(node.id)}
          isInSelectionContext={selectionContextNodeIds.has(node.id)}
          hasActiveSelection={hasActiveRenderableSelection}
          isDragActive={isDragActive}
          draggingNodeId={draggingNodeId}
          forcedDropTarget={forcedDropTarget}
          onSelect={onNodeSelect}
          onTextEdit={onTextEdit}
          renderChildren={renderNodeTree}
          childExtents={childExtentsMap.get(node.id)}
          readOnly={readOnly}
          previewData={previewData}
          applySelectionDeemphasis={!readOnly}
        />
      ));
    return renderedChildren;
  }, [
    activeReferenceNodeId,
    childExtentsMap,
    childrenMap,
    nodesById,
    constrainedCounterpartNodeIds,
    forcedDropTarget,
    draggingNodeId,
    hasActiveRenderableSelection,
    isDragActive,
    onNodeSelect,
    onTextEdit,
    previewData,
    readOnly,
    selectionContextNodeIds,
    selectedNodeId,
  ]);

  const rootParentId = rootDropMeta?.id;
  const pressStartedOnBlockRef = useRef(false);
  const selectedNode = selectedNodeId ? nodesById.get(selectedNodeId) : undefined;
  const selectedResizeHandles = useMemo(() => resolveResizeHandles(selectedNode), [selectedNode]);
  const canvasWidth = defaultPageNode?.size.width ?? DESIGNER_CANVAS_WIDTH;
  const canvasHeight = defaultPageNode?.size.height ?? DESIGNER_CANVAS_HEIGHT;

  const handlePointerMove: React.PointerEventHandler<HTMLDivElement> = (event) => {
    if (readOnly) {
      return;
    }
    if (!artboardRef.current) {
      return;
    }
    const rect = artboardRef.current.getBoundingClientRect();
    const rawX = (event.clientX - rect.left) / canvasScale;
    const rawY = (event.clientY - rect.top) / canvasScale;
    const x = snapToGrid ? Math.round(rawX / gridSize) * gridSize : rawX;
    const y = snapToGrid ? Math.round(rawY / gridSize) * gridSize : rawY;
    onPointerLocationChange({ x, y });
  };

  const handlePointerLeave = () => {
    if (!readOnly) {
      onPointerLocationChange(null);
    }
  };

  useEffect(() => {
    if (!readOnly) {
      onPointerLocationChange(null);
    }
  }, [canvasScale, snapToGrid, gridSize, onPointerLocationChange, readOnly]);

  return (
    <CanvasAstContext.Provider value={canvasAst}>
    <InsertionMarkerContext.Provider value={insertionMarker}>
    <style>{AUTHORED_SURFACE_CSS}</style>
    <div
      className="relative flex-1 overflow-auto bg-slate-100 dark:bg-[rgb(var(--color-background))]"
      data-designer-canvas-viewport="true"
      onPointerDownCapture={(event) => {
        // A click's target is the common ancestor of where the press and the release landed.
        // Press on a block and release on its resize handle (which sits outside the block's
        // subtree) and the click arrives here: only a press that started on empty canvas
        // may deselect.
        const target = event.target instanceof Element ? event.target : null;
        pressStartedOnBlockRef.current = Boolean(target?.closest(PRESS_ON_BLOCK_SELECTOR));
      }}
      onClick={() => {
        // Consumed per press, so a click without a pointerdown (keyboard, programmatic)
        // is treated as an empty-canvas click rather than inheriting an earlier press.
        const startedOnBlock = pressStartedOnBlockRef.current;
        pressStartedOnBlockRef.current = false;
        if (!readOnly && !startedOnBlock) {
          onNodeSelect(null);
        }
      }}
    >
      <div className="relative flex-1" style={{ padding: '32px' }}>
        <div
          className="relative mx-auto"
          style={{
            width: canvasWidth * canvasScale,
            height: canvasHeight * canvasScale,
          }}
        >
          {showRulers && (
            <CanvasRulers
              width={canvasWidth}
              height={canvasHeight}
              canvasScale={canvasScale}
              selection={
                selectedFrame
                  ? {
                      x: { start: selectedFrame.left, end: selectedFrame.left + selectedFrame.width },
                      y: { start: selectedFrame.top, end: selectedFrame.top + selectedFrame.height },
                    }
                  : null
              }
            />
          )}
          <div
            ref={setArtboardNodeRef}
            className={clsx(
              'relative rounded-lg border border-slate-300 dark:border-slate-600 shadow-inner bg-white dark:bg-slate-900',
              forcedDropTarget === 'canvas' && 'ring-2 ring-emerald-500'
            )}
            data-designer-canvas="true"
            style={{
              width: canvasWidth,
              height: canvasHeight,
              minHeight: canvasHeight,
              transform: `scale(${canvasScale})`,
              transformOrigin: 'top left',
              ...backgroundStyle,
            }}
            onPointerMove={handlePointerMove}
            onPointerLeave={handlePointerLeave}
            onClick={(e) => {
              e.stopPropagation();
              if (!readOnly) {
                onNodeSelect(null);
              }
            }}
          >
            <div className="absolute left-3 top-2 z-20 rounded bg-slate-900/80 px-2 py-0.5 text-[10px] uppercase tracking-wide text-white pointer-events-none">
              {t('designer.canvas.templateBoundary', { defaultValue: 'Template boundary' })}
            </div>
            {canvasLocaleLabel && (
              // Translated labels follow the Preview language; say so, or a German canvas looks like a bug.
              <div
                className="absolute right-3 top-2 z-20 rounded border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-900/40 px-2 py-0.5 text-[10px] text-sky-700 dark:text-sky-300 pointer-events-none"
                data-automation-id="designer-canvas-locale-chip"
              >
                {t('designer.canvas.localeChip', {
                  defaultValue: 'Translated labels shown in {{language}} (Preview language)',
                  language: canvasLocaleLabel,
                })}
              </div>
            )}
            <div
              className="absolute inset-0"
            >
            <div
              className="absolute inset-0"
              style={{
                boxSizing: 'border-box',
                ...(rootDropMeta ? resolveContainerLayoutStyle(getNodeLayout(rootDropMeta)) : {}),
              }}
            >
              {rootParentId && renderNodeTree(rootParentId)}
            </div>
            {!readOnly && !isDragActive && selectedNode && selectedResizeHandles.length > 0 && (
              <SelectionAdorner
                nodeId={selectedNode.id}
                artboard={artboardElement}
                canvasScale={canvasScale}
                handles={selectedResizeHandles}
                onResize={onResize}
                onResetSize={onResetSize}
                layoutKey={nodes}
                onFrameChange={setSelectedFrame}
              />
            )}
            {showGuides && guides.map((guide) => (
              <div
                key={`${guide.type}-${guide.position}`}
                className={clsx(
                  'absolute pointer-events-none',
                  guide.type === 'vertical' ? 'w-px h-full bg-blue-400/60' : 'h-px w-full bg-blue-400/60'
                )}
                style={guide.type === 'vertical' ? { left: guide.position } : { top: guide.position }}
              >
                <span className="absolute text-[10px] bg-white dark:bg-[rgb(var(--color-card))] px-1 text-blue-500">
                  {guide.description}
                </span>
              </div>
            ))}
          </div>
        </div>
        </div>
      </div>
    </div>
    </InsertionMarkerContext.Provider>
    </CanvasAstContext.Provider>
  );
};

export const __designCanvasSelectionTestUtils = {
  isRenderableCanvasNode,
  hasRenderableActiveSelection,
  collectSelectionContextNodeIds,
  hasMovedBeyondThreshold,
  isInsideSelectedContainer,
  shouldDeemphasizeNode,
};

export const __designCanvasPreviewTestUtils = {
  resolveTotalsRowPreviewModel,
  resolveSectionBorderStyle,
  resolveFieldBorderStyle,
  resolveFontWeightStyle,
  resolveTableBorderPreset,
  resolveTableBorderConfig,
};
