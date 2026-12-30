import { documentImageReferenceId } from './documentImageReference';
import { escapeStyleElementText, isTemplateStyleToken, isTemplateStyleValue, TEMPLATE_CSS_IDENTIFIER, toCssProperty } from './templateCss';
import { resolveEvaluatedCollection } from './collectionResolution';
import { TemplateEvaluationError } from './evaluator';
import { localizeTimePresentation } from './timePresentationLocalization';
import type { TemplateLabelTranslator } from './i18nLabels';
import React from 'react';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import { SYSTEM_DATE_FORMAT, type CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import type {
  TemplateAst,
  TemplateChildRows,
  TemplateDynamicTableNode,
  TemplateFieldBorderStyle,
  TemplateI18nText,
  TemplateNode,
  TemplateNodeStyleRef,
  TemplateStyleDeclaration,
  TemplateTableColumn,
  TemplateValueExpression,
  TemplateValueFormat,
} from '@alga-psa/types';
import { formatTemplateDateValue, formatTemplateFieldValue } from './fieldFormatting';
import { templateI18nTextToString } from './i18nLabels';
import { formatTemplateValue } from './valueFormatting';

// Last-resort currency when template metadata carries an invalid code.
const FALLBACK_CURRENCY = 'USD';
import type { TemplateEvaluationResult } from './evaluator';
import { decodeTemplatePathExpression } from './templateInterpolationFilters';
import { normalizeTemplateAstFieldBorderDefaults } from './normalize';
import { resolveTemplatePrintSettingsFromAst } from './printSettings';
import { convertBlockContentToHTML } from '@alga-psa/formatting/blocknoteUtils';

type UnknownRecord = Record<string, unknown>;

type RenderScope = {
  /**
   * The current row/item for the innermost repeat region. Path expressions
   * resolve against this value first (same behavior as dynamic-table cells).
   */
  row?: UnknownRecord;
  /**
   * Named item map for repeat regions. When a repeating stack pushes
   * `scope.items[<node.repeat.itemBinding>] = currentItem`, inner nodes
   * whose binding ids begin with `<itemBinding>` (e.g. `group.items`) can
   * resolve against this map instead of the global `evaluation.bindings`.
   */
  items?: Record<string, UnknownRecord>;
};

type RenderContext = {
  resolveImageSource?: (source: string) => string | null;
  ast: TemplateAst;
  locale: string;
  /** The recipient country's date shape: digit order, separator and clock. */
  dateFormat: CountryDateFormat;
  currencyCode: string;
  /** The `documents` label translator, for default wording such as Yes/No. */
  t?: TemplateLabelTranslator;
  /**
   * Barcode SVGs from the async server prepass, keyed by node id. Undefined means "no prepass"
   * (designer / client preview): barcode nodes render a placeholder. When provided, a barcode node
   * without an entry is a bug and throws.
   */
  barcodes?: Record<string, string>;
  /**
   * Node ids that nothing drawing ink follows: the document's last inked child,
   * its own last inked child, and so on, plus the inkless blocks trailing each
   * of them. A forced page break on any of these opens a page there is nothing
   * to put on, so honouring it would print an empty final page.
   */
  trailingNodeIds: Set<string>;
};

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * True when a resolved value is authored structured content (a non-empty
 * BlockNote block array or a ProseMirror doc). A plain string — the legacy
 * terms projection — is not structured and renders as pre-line text, and so
 * does a JSON array that is not made of typed blocks (`["see appendix"]`).
 */
const isStructuredBlockContent = (value: unknown): boolean => {
  let content = value;
  if (typeof content === 'string') {
    try {
      content = JSON.parse(content);
    } catch {
      return false;
    }
  }
  if (Array.isArray(content)) {
    return content.length > 0 && content.every((block) => isRecord(block) && typeof block.type === 'string');
  }
  return isRecord(content) && content.type === 'doc';
};

/**
 * A display string as it should appear. Key references are normally resolved
 * upstream by `resolveTemplateAstI18n`; anything that reaches the renderer
 * unresolved renders as its authored English rather than leaking a raw key.
 */
const displayText = (value: TemplateI18nText | undefined): string | undefined =>
  value === undefined ? undefined : templateI18nTextToString(value);

const parsePxLength = (value: unknown): number | undefined => {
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
  const numeric = Number.parseFloat(trimmed.replace(/px$/i, '').trim());
  return Number.isFinite(numeric) ? numeric : undefined;
};

const joinClassNames = (...values: Array<string | null | undefined | false>): string =>
  values.filter(Boolean).join(' ');

const sanitizeCssIdentifier = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, '-');

const toSafeCssIdentifier = (value: string): string | null => TEMPLATE_CSS_IDENTIFIER.test(value) ? value : null;

export const normalizeImageSrc = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const source = value.trim();
  return documentImageReferenceId(source) !== null || /^(?:https?:\/\/|data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,)/i.test(source)
    ? source
    : null;
};

const getPathValue = (target: unknown, path: string): unknown => {
  if (!path) {
    return target;
  }
  return path.split('.').reduce<unknown>((current, segment) => {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      return current[Number(segment)];
    }
    if (typeof current === 'object') {
      return (current as Record<string, unknown>)[segment];
    }
    return undefined;
  }, target);
};

const styleEntries = (declaration: TemplateStyleDeclaration) =>
  isRecord(declaration) ? Object.entries(declaration).filter(([key, value]) => isTemplateStyleValue(key, value)) : [];

export const styleDeclarationToCss = (declaration: TemplateStyleDeclaration): string =>
  escapeStyleElementText(styleEntries(declaration)
    .map(([key, value]) => `${toCssProperty(key)}: ${value};`)
    .join(' '));

const styleDeclarationToReactStyle = (declaration?: TemplateStyleDeclaration): React.CSSProperties | undefined =>
  declaration ? Object.fromEntries(styleEntries(declaration)) : undefined;

const resolveStyleRef = (
  styleRef?: TemplateNodeStyleRef
): { className: string | null; style?: React.CSSProperties } => {
  if (!styleRef) {
    return { className: null, style: undefined };
  }
  const className =
    Array.isArray(styleRef.tokenIds) && styleRef.tokenIds.length > 0
      ? styleRef.tokenIds
          .map((tokenId) => toSafeCssIdentifier(tokenId))
          .filter((tokenId): tokenId is string => Boolean(tokenId))
          .map((tokenId) => `ast-${tokenId}`)
          .join(' ')
      : null;
  return { className, style: styleDeclarationToReactStyle(styleRef.inline) };
};

const resolveFieldBorderStyle = (
  borderStyle: TemplateFieldBorderStyle | undefined
): React.CSSProperties => {
  if (borderStyle === 'none') {
    return {
      padding: '0',
      border: '0',
      backgroundColor: 'transparent',
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'flex-start',
    };
  }
  if (borderStyle === 'box') {
    return {
      padding: '6px 8px',
      border: '1px solid #cbd5e1',
      borderRadius: '4px',
      backgroundColor: 'transparent',
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'center',
    };
  }
  return {
    padding: '2px 4px',
    border: '0',
    borderBottom: '1px solid #cbd5e1',
    borderRadius: '0',
    backgroundColor: 'transparent',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  };
};

/** The designer's Page Break block: a rule-less divider whose only job is the break. */
const isPageBreakDivider = (node: TemplateNode): boolean =>
  node.type === 'divider' && isRecord(node.style?.inline) && node.style.inline.breakAfter === 'page';

/**
 * True when a node puts nothing on the page it would open. Conservative: only a
 * Page Break block (and a wrapper holding nothing but those) is known to draw
 * no ink — anything else is assumed to print something.
 */
const drawsNoInk = (node: TemplateNode): boolean => {
  if (isPageBreakDivider(node)) return true;
  const children: TemplateNode[] = Array.isArray(node.children) ? node.children : [];
  return children.length > 0 && children.every(drawsNoInk);
};

/**
 * The nodes that close the document: its last child that draws ink, that
 * child's own last inked child, and so on — plus the inkless blocks trailing
 * each of them. Only these can carry a forced break with nothing after it.
 *
 * Skipping the inkless trailing blocks is what keeps a Page Break dropped after
 * a block that already ended with one from printing a blank sheet: the first
 * break would otherwise open a page occupied solely by the second (itself
 * dropped for being last).
 */
export const collectTrailingNodeIds = (root: TemplateNode): Set<string> => {
  const ids = new Set<string>();
  const addSubtree = (node: TemplateNode) => {
    ids.add(node.id);
    (Array.isArray(node.children) ? node.children : []).forEach(addSubtree);
  };

  let current: TemplateNode | undefined = root;
  while (current) {
    const children: TemplateNode[] = Array.isArray(current.children) ? current.children : [];
    let index = children.length - 1;
    while (index >= 0 && drawsNoInk(children[index])) {
      // Every break inside an inkless block is equally pointless, however deeply
      // the author nested it.
      addSubtree(children[index]);
      index -= 1;
    }
    const lastInked = index >= 0 ? children[index] : undefined;
    if (!lastInked) break;
    ids.add(lastInked.id);
    current = lastInked;
  }
  return ids;
};

/**
 * Strip a forced break that would open a page with nothing on it: a
 * `break-after: page` nothing inked follows, or a `break-before: page` on a
 * block that itself draws no ink and is followed by none either.
 */
const dropPointlessPageBreak = (
  style: React.CSSProperties | undefined,
  node: TemplateNode,
  ctx: RenderContext
): React.CSSProperties | undefined => {
  if (!style || !ctx.trailingNodeIds.has(node.id)) return style;
  const dropsAfter = style.breakAfter === 'page';
  const dropsBefore = style.breakBefore === 'page' && drawsNoInk(node);
  if (!dropsAfter && !dropsBefore) return style;
  return {
    ...style,
    ...(dropsAfter ? { breakAfter: 'auto' as const } : {}),
    ...(dropsBefore ? { breakBefore: 'auto' as const } : {}),
  };
};

const resolveSyntheticRootDocumentStyle = (ast: TemplateAst): React.CSSProperties | undefined => {
  if (ast.layout.type !== 'document' || !isRecord(ast.metadata?.printSettings)) {
    return undefined;
  }

  const documentInlineStyle = styleDeclarationToReactStyle(ast.layout.style?.inline);
  const documentPaddingPx = parsePxLength(documentInlineStyle?.padding);
  if (documentPaddingPx !== undefined && documentPaddingPx > 0) {
    return undefined;
  }

  const pageSectionCandidate =
    ast.layout.children.length === 1 && ast.layout.children[0]?.type === 'section'
      ? ast.layout.children[0]
      : null;
  const pageInlineStyle = styleDeclarationToReactStyle(pageSectionCandidate?.style?.inline);
  const pagePaddingPx = parsePxLength(pageInlineStyle?.padding);
  if (pagePaddingPx !== undefined && pagePaddingPx > 0) {
    return undefined;
  }

  const resolvedPrintSettings = resolveTemplatePrintSettingsFromAst(ast);
  if (resolvedPrintSettings.marginPx <= 0) {
    return undefined;
  }

  return {
    padding: `${resolvedPrintSettings.marginPx}px`,
    boxSizing: 'border-box',
  };
};

const formatValue = (
  value: unknown,
  format: TemplateValueFormat | undefined,
  ctx: RenderContext,
  valueLabels?: Record<string, TemplateI18nText>
): string => {
  if (value === null || value === undefined) {
    return '';
  }

  return formatTemplateValue({
    value,
    valueLabels,
    t: ctx.t,
    fallback: (unlabeled) => formatUnlabeledValue(unlabeled, format, ctx),
  });
};

// LEVERAGE: pattern value-format-paths — currency/number/date formatting is written twice (here and in fieldFormatting.ts formatPrimitiveValue) with different coercion rules; only the label/boolean layer is shared via formatTemplateValue.
const formatUnlabeledValue = (value: unknown, format: TemplateValueFormat | undefined, ctx: RenderContext): string => {

  const normalizedFormat: TemplateValueFormat = format ?? 'text';

  if (normalizedFormat === 'date') {
    // Shared UTC-pinned formatter: date-only values must not shift with the
    // server process timezone (e.g. YYYY-MM-DD snapshot dates in negative
    // UTC offsets), and preview/PDF must agree with field formatting.
    return formatTemplateDateValue(String(value), ctx.locale, ctx.dateFormat);
  }

  if (normalizedFormat === 'currency') {
    const numeric = typeof value === 'number' ? value : Number(String(value));
    if (!Number.isFinite(numeric)) {
      return String(value);
    }
    try {
      // One formatter for every surface: the exponent comes from the currency and
      // the glyph from the product's symbol table, so a preview or PDF reads
      // "R 12.34" like the entry screens do — not Intl's "ZAR 12.34".
      const currency = ctx.currencyCode || FALLBACK_CURRENCY;
      return formatCurrencyFromMinorUnits(numeric, ctx.locale, currency);
    } catch {
      // Invalid currency code in template metadata — last-resort fallback.
      return formatCurrencyFromMinorUnits(numeric, ctx.locale, FALLBACK_CURRENCY);
    }
  }

  if (normalizedFormat === 'number') {
    const numeric = typeof value === 'number' ? value : Number(String(value));
    return Number.isFinite(numeric) ? String(numeric) : String(value);
  }

  return String(value);
};

/**
 * Table cells may stack lines (e.g. an item name over its description). Drop the
 * blank lines a missing part leaves behind and keep the remaining line breaks —
 * same multiline convention field nodes already use.
 */
const resolveTableCellText = (text: string): { text: string; multiline: boolean } => {
  if (!text.includes('\n')) {
    return { text, multiline: false };
  }

  const trimmed = text.replace(/^[^\S\n]*\n+/, '').replace(/\n+[^\S\n]*$/, '');
  return { text: trimmed, multiline: trimmed.includes('\n') };
};

interface RenderedCellLine {
  text: string;
  style?: React.CSSProperties;
  className?: string | null;
}

/**
 * A table column may carry stacked per-line content (`lines`). Each line that
 * resolves to non-empty text renders on its own styled line inside the cell;
 * blank lines (missing names, absent descriptions) are dropped. When a column
 * has no `lines`, or every line resolves empty, the function returns null so
 * the caller falls back to the flat `value` expression — keeping discount and
 * custom rows whose name is absent readable. A line repeating text the cell
 * already shows is dropped, so stacks such as the standard quote description
 * (line `description` over `catalog_description`) print the text once.
 */
const resolveColumnCellLines = (
  column: TemplateTableColumn,
  evaluation: TemplateEvaluationResult,
  scope: RenderScope,
  ctx: RenderContext
): RenderedCellLine[] | null => {
  if (!Array.isArray(column.lines) || column.lines.length === 0) {
    return null;
  }

  const resolveLine = (line: NonNullable<TemplateTableColumn['lines']>[number]): RenderedCellLine => {
    const raw = resolveExpressionValue(line.value, evaluation, scope, ctx);
    const { className: lineClassName, style: lineStyle } = resolveStyleRef(line.style);
    return {
      text: formatValue(raw ?? '', line.format ?? column.format, ctx, line.valueLabels ?? column.valueLabels),
      style: lineStyle,
      className: lineClassName,
    };
  };
  const nonEmpty = (entry: RenderedCellLine): boolean => entry.text.trim().length > 0;
  const withoutRepeats = (entries: RenderedCellLine[]): RenderedCellLine[] => {
    const seen = new Set<string>();
    return entries.filter((entry) => {
      const key = entry.text.trim();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  // Primary lines decide whether the stack replaces the flat value; a
  // supplemental line (an annotation such as an optional-row marker) only
  // ever follows what the cell already shows.
  const primary = column.lines.filter((line) => !line.supplemental).map(resolveLine).filter(nonEmpty);
  const supplemental = column.lines.filter((line) => line.supplemental).map(resolveLine).filter(nonEmpty);

  if (primary.length > 0) {
    return withoutRepeats([...primary, ...supplemental]);
  }
  if (supplemental.length > 0) {
    const value = resolveExpressionValue(column.value, evaluation, scope, ctx);
    const flat: RenderedCellLine = { text: formatValue(value ?? '', column.format, ctx, column.valueLabels) };
    return withoutRepeats([...(nonEmpty(flat) ? [flat] : []), ...supplemental]);
  }
  return null;
};

/**
 * Cell content for a table column. Stacked `lines` win when any resolves to
 * non-empty text; otherwise the column's flat `value` renders exactly as before.
 */
const renderTableCellContent = (
  column: TemplateTableColumn,
  evaluation: TemplateEvaluationResult,
  rowScope: RenderScope,
  ctx: RenderContext
): React.ReactNode => {
  const lines = resolveColumnCellLines(column, evaluation, rowScope, ctx);
  if (lines) {
    return lines.map((line, index) => {
      const normalized = resolveTableCellText(line.text);
      return (
        <div
          key={`${column.id}-line-${index}`}
          className={joinClassNames('ast-table-cell-line', line.className) || undefined}
          style={{ ...(line.style ?? {}), ...(normalized.multiline ? { whiteSpace: 'pre-line' } : {}) }}
        >
          {normalized.text}
        </div>
      );
    });
  }

  const value = resolveExpressionValue(column.value, evaluation, rowScope, ctx);
  const cell = resolveTableCellText(formatValue(value ?? '', column.format, ctx, column.valueLabels));
  return cell.multiline ? <span style={{ whiteSpace: 'pre-line' }}>{cell.text}</span> : cell.text;
};


/**
 * Signed quantity change shown before a child-row quantity. Null, non-numeric
 * and zero changes render nothing; positive and negative values are signed
 * ("+2" / "\u22121") and toned. Digits use the document locale.
 */
const resolveSignedChange = (
  raw: unknown,
  ctx: RenderContext
): { text: string; tone: 'positive' | 'negative' } | null => {
  if (raw === null || raw === undefined || raw === '') return null;
  const numeric = typeof raw === 'number' ? raw : Number(String(raw));
  if (!Number.isFinite(numeric) || numeric === 0) return null;
  let digits: string;
  try {
    digits = new Intl.NumberFormat(ctx.locale || 'en-US', { maximumFractionDigits: 4 }).format(Math.abs(numeric));
  } catch {
    digits = String(Math.abs(numeric));
  }
  return numeric > 0
    ? { text: `+${digits}`, tone: 'positive' }
    : { text: `\u2212${digits}`, tone: 'negative' };
};

/** Child-row numbers follow the document locale (quantities may be fractional). */
const formatChildValue = (
  value: unknown,
  format: TemplateValueFormat | undefined,
  ctx: RenderContext,
  valueLabels?: Record<string, TemplateI18nText>
): string => {
  // An unbound value is blank whatever the format (currency would otherwise render $0.00).
  if (value === undefined || value === null || value === '') return '';
  if (format === 'number' && value !== null && value !== undefined && value !== '') {
    const numeric = typeof value === 'number' ? value : Number(String(value));
    if (Number.isFinite(numeric)) {
      try {
        return new Intl.NumberFormat(ctx.locale || 'en-US', { maximumFractionDigits: 4 }).format(numeric);
      } catch {
        return String(numeric);
      }
    }
  }
  return formatValue(value ?? '', format, ctx, valueLabels);
};

const resolveChildItems = (childRows: TemplateChildRows, parentRow: UnknownRecord, parentBinding: string, scope: RenderScope): UnknownRecord[] => {
  // The source path is written relative to the parent binding (`item.components`).
  const prefix = `${parentBinding}.`;
  const relative = childRows.sourcePath.startsWith(prefix) ? childRows.sourcePath.slice(prefix.length) : childRows.sourcePath;
  const source = getPathValue(parentRow, relative);
  if (!Array.isArray(source)) return [];
  return source.filter(isRecord);
};

const renderChildRow = (
  node: TemplateDynamicTableNode,
  childRows: TemplateChildRows,
  child: UnknownRecord,
  parentRow: UnknownRecord,
  key: string,
  evaluation: TemplateEvaluationResult,
  scope: RenderScope,
  ctx: RenderContext
): React.ReactNode => {
  const childScope: RenderScope = {
    ...scope,
    row: child,
    items: { ...scope.items, [node.repeat.itemBinding]: parentRow, [childRows.itemBinding]: child },
  };
  const { className: rowClassName, style: rowStyle } = resolveStyleRef(childRows.style);
  return (
    <tr key={key} className={joinClassNames('ast-child-row', rowClassName) || undefined} style={rowStyle}>
      {node.columns.map((column, columnIndex) => {
        const cell = childRows.cells[column.id];
        const { className: colClassName, style: colStyle } = resolveStyleRef(column.style);
        const alignRight = column.format === 'currency' || column.format === 'number';
        const tdStyle = { ...(colStyle ?? {}), ...(alignRight ? { textAlign: 'right' as const } : {}) };
        if (!cell) {
          return <td key={column.id} className={colClassName || undefined} style={tdStyle} />;
        }
        const { className: cellClassName, style: cellStyle } = resolveStyleRef(cell.style);
        const change = cell.change
          ? resolveSignedChange(resolveExpressionValue(cell.change.value, evaluation, childScope, ctx), ctx)
          : null;
        const lineSource = cell.lines?.length
          ? cell.lines.map((line) => {
              const { className, style: lineStyle } = resolveStyleRef(line.style);
              return {
                text: formatChildValue(resolveExpressionValue(line.value, evaluation, childScope, ctx), line.format ?? cell.format, ctx, line.valueLabels ?? cell.valueLabels),
                className,
                style: lineStyle,
              };
            }).filter((line) => line.text.trim().length > 0)
          : [];
        const flat = formatChildValue(resolveExpressionValue(cell.value, evaluation, childScope, ctx), cell.format, ctx, cell.valueLabels);
        const lineEntries = lineSource.length > 0 ? lineSource : flat.trim().length > 0 ? [{ text: flat, className: null as string | null, style: undefined as React.CSSProperties | undefined }] : [];
        const isMarkerColumn = columnIndex === 0;
        return (
          <td
            key={column.id}
            className={joinClassNames(colClassName, cellClassName, isMarkerColumn ? 'ast-child-row-lead' : null) || undefined}
            style={{ ...tdStyle, ...(cellStyle ?? {}), ...(isMarkerColumn ? { paddingLeft: '20px' } : {}) }}
          >
            {change ? (
              <span className={`ast-change ast-change-${change.tone}`} style={{ color: change.tone === 'positive' ? '#15803d' : '#b91c1c', marginRight: '4px', fontWeight: 600 }}>
                {change.text}
              </span>
            ) : null}
            {lineEntries.map((line, lineIndex) => (
              <div
                key={`${column.id}-line-${lineIndex}`}
                className={joinClassNames(change ? 'ast-child-inline' : 'ast-table-cell-line', line.className) || undefined}
                style={{ ...(line.style ?? {}), ...(change ? { display: 'inline' } : {}) }}
              >
                {isMarkerColumn && lineIndex === 0 ? '\u2022 ' : ''}
                {line.text}
              </div>
            ))}
            {isMarkerColumn && lineEntries.length === 0 ? '\u2022' : null}
          </td>
        );
      })}
    </tr>
  );
};

/** A totals value that has nothing to report: absent, blank, or numerically zero. */
const isZeroOrEmptyTotal = (raw: unknown): boolean => {
  if (raw === null || raw === undefined) return true;
  if (typeof raw === 'number') return raw === 0;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length === 0 || (Number.isFinite(Number(trimmed)) && Number(trimmed) === 0);
  }
  return false;
};

/**
 * Collapsed table borders cannot be rounded, so an authored radius would be
 * silently dropped; a rounded table switches to separate borders with no spacing,
 * which draws the same lines and honours the corners.
 */
const resolveTableStyle = (style: React.CSSProperties | undefined): React.CSSProperties | undefined =>
  style?.borderRadius !== undefined
    ? { borderCollapse: 'separate', borderSpacing: 0, overflow: 'hidden', ...style }
    : style;

const buildAstCss = (ast: TemplateAst): string => {
  const baseCss = `
.invoice-template-root {
  font-family: var(--font-inter, 'Inter'), 'Inter', ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  font-size: 14px;
  line-height: 1.35;
  color: #111827;
}

.invoice-template-root section { margin: 0 0 16px; }
.invoice-template-root h2 { margin: 0 0 8px; font-size: 18px; font-weight: 700; }
.invoice-template-root p { margin: 0; }

.invoice-template-root table {
  width: 100%;
  border-collapse: collapse;
  margin: 8px 0 16px;
}
.invoice-template-root thead th {
  border-bottom: 1px solid #e5e7eb;
  font-weight: 600;
  text-align: left;
  padding: 6px 8px;
}
.invoice-template-root tbody td {
  padding: 6px 8px;
  vertical-align: top;
}
.invoice-template-root .ast-table-cell-line {
  white-space: pre-line;
}
.invoice-template-root .ast-table-cell-line + .ast-table-cell-line {
  margin-top: 2px;
}
.invoice-template-root tbody tr + tr td { border-top: 1px solid #f3f4f6; }

.invoice-template-root .ast-node-type-field {
  display: flex;
  gap: 6px;
}

.invoice-template-root .ast-node-type-totals > .ast-totals-row {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  padding: 2px 0;
}
@media print {
  .invoice-template-root thead { display: table-header-group; }
  .invoice-template-root tbody tr,
  .invoice-template-root .ast-node-type-totals { break-inside: avoid; }
  /* A bundle row stays with its first component row. */
  .invoice-template-root tbody tr.ast-has-child-rows { break-after: avoid; }
  /* A section heading never sits alone at the foot of a page: the heading
     may not end a page and whatever follows it may not start one. */
  .invoice-template-root section > h2 { break-after: avoid; }
  .invoice-template-root section > h2 + * { break-before: avoid; }
  /* The stock signature block (every standard quote layout and the tenant
     clones frozen from them share the id) is signed as one unit. */
  .invoice-template-root #signature-block { break-inside: avoid; }
}
.invoice-template-root .ast-totals-value {
  text-align: right;
  white-space: nowrap;
}
`.trim();

  const classRules = Object.entries(ast.styles?.classes ?? {})
    .map(([className, declaration]) => {
      const safeClassName = toSafeCssIdentifier(className);
      if (!safeClassName) return '';
      const css = styleDeclarationToCss(declaration);
      return css ? `.ast-${safeClassName} { ${css} }` : '';
    })
    .filter(Boolean)
    .join('\n');

  const tokenRules = Object.values(ast.styles?.tokens ?? {})
    .map((token) => {
      const safeTokenId = typeof token?.id === 'string' ? toSafeCssIdentifier(token.id) : null;
      if (!safeTokenId || !isTemplateStyleToken(token.value)) return '';
      return `--${safeTokenId}: ${token.value};`;
    })
    .filter(Boolean)
    .join(' ');

  const rootRule = tokenRules.length > 0 ? `.invoice-template-root { ${tokenRules} }\n` : '';
  return `${baseCss}\n${rootRule}${classRules}`.trim();
};

const resolveExpressionValue = (
  expression: TemplateValueExpression,
  evaluation: TemplateEvaluationResult,
  scope: RenderScope,
  ctx: RenderContext
): unknown => {
  switch (expression.type) {
    case 'literal':
      return expression.value;
    case 'binding': {
      const value = evaluation.bindings[expression.bindingId];
      // LEVERAGE: Binding expressions carry a localized fallback because the AST has no separate optional-binding node.
      return value == null || (typeof value === 'string' && value.trim() === '')
        ? displayText(expression.fallback)
        : value;
    }
    case 'path': {
      const parsedPath = decodeTemplatePathExpression(expression.path);
      const rowValue = scope.row ? getPathValue(scope.row, parsedPath.path) : undefined;
      const resolvedValue =
        rowValue !== undefined
          ? rowValue
          : getPathValue(scope.items, parsedPath.path) ?? getPathValue(evaluation.bindings.invoice, parsedPath.path);

      if (resolvedValue === undefined) {
        return undefined;
      }

      if (parsedPath.filter === 'currency') {
        return formatValue(resolvedValue, 'currency', ctx);
      }

      if (parsedPath.filter === 'daterange') {
        const endPath = parsedPath.path.replace(/Start$/, 'End');
        const endValue = (scope.row ? getPathValue(scope.row, endPath) : undefined) ?? getPathValue(scope.items, endPath);
        const start = formatValue(resolvedValue, 'date', ctx);
        const end = endValue === undefined || endValue === null ? '' : formatValue(endValue, 'date', ctx);
        return start && end ? `${start} \u2013 ${end}` : start;
      }

      return resolvedValue;
    }
    case 'i18n':
      return expression.defaultValue;
    case 'template': {
      const args = expression.args ?? {};
      return expression.template.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_match, name: string) => {
        const arg = args[name];
        if (arg) {
          const argValue = resolveExpressionValue(arg, evaluation, scope, ctx);
          return String(argValue ?? '');
        }
        if (scope.row) {
          const rowValue = getPathValue(scope.row, name);
          if (rowValue !== undefined) {
            return String(rowValue);
          }
        }
        const invoiceValue = getPathValue(scope.items, name) ?? getPathValue(evaluation.bindings.invoice, name);
        return String(invoiceValue ?? '');
      });
    }
    default:
      return '';
  }
};

/**
 * Resolve an array value referenced by `bindingId` against either the render
 * scope's named item map (for nested dynamic-tables inside a repeating stack)
 * or the global evaluation bindings.
 *
 * Scope wins when the head of a dotted bindingId matches a key present in
 * `scope.items`. For example, with an outer repeating stack pushing
 * `scope.items.group = <currentGroup>`, an inner dynamic-table with
 * `repeat.sourceBinding.bindingId = 'group.items'` walks the `items` path
 * against the current group rather than looking up a (non-existent) global
 * binding called `group.items`. Plain bindingIds and anything that does not
 * shadow a scope entry fall through to the usual global lookup — so
 * `lineItems`, `groupsByLocation`, `lineItems.grouped`, etc., behave
 * identically to before.
 */
const resolveCollection = (
  ast: TemplateAst,
  bindingId: string,
  evaluation: TemplateEvaluationResult,
  scope: RenderScope,
): UnknownRecord[] => {
  const { rows, diagnostic } = resolveEvaluatedCollection(ast, evaluation, bindingId, scope.items);
  if (diagnostic) throw new TemplateEvaluationError('INVALID_SOURCE_COLLECTION', diagnostic);
  return rows;
};

const isBlankText = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (typeof value === 'string' && value.trim().length === 0) ||
  (Array.isArray(value) && value.length === 0);

/**
 * Whether a node paints anything a reader can see once its bindings resolve.
 *
 * Used to decide if a titled `section` has content to head. Leaf text nodes
 * are visible when their resolved value has non-whitespace text (structured
 * block content counts by its plain-text projection, so an authored-but-empty
 * paragraph is still empty); images when their source resolves; containers
 * when any child does (a repeating stack over an empty collection does not).
 * Every other node type — fields, tables (which render a header row or their
 * empty-state text), totals, page breaks — always paints and counts as visible.
 */
const nodeHasVisibleContent = (
  node: TemplateNode,
  evaluation: TemplateEvaluationResult,
  scope: RenderScope,
  ctx: RenderContext,
): boolean => {
  switch (node.type) {
    case 'text':
      return !isBlankText(resolveExpressionValue(node.content, evaluation, scope, ctx));
    case 'richText': {
      const content = resolveExpressionValue(node.content, evaluation, scope, ctx);
      if (!isStructuredBlockContent(content)) return !isBlankText(content);
      const html = convertBlockContentToHTML(content);
      return !isBlankText(html.replace(/<[^>]*>/g, '')) || /<(?:img|table|hr)\b/.test(html);
    }
    case 'image':
      return normalizeImageSrc(resolveExpressionValue(node.src, evaluation, scope, ctx)) !== null;
    case 'section':
    case 'document':
      return node.children.some((child) => nodeHasVisibleContent(child, evaluation, scope, ctx));
    case 'stack':
      if (node.repeat) {
        return resolveCollection(ctx.ast, node.repeat.sourceBinding.bindingId, evaluation, scope).length > 0;
      }
      return node.children.some((child) => nodeHasVisibleContent(child, evaluation, scope, ctx));
    default:
      return true;
  }
};

const renderNode = (
  node: TemplateNode,
  evaluation: TemplateEvaluationResult,
  scope: RenderScope,
  ctx: RenderContext,
  rootDocumentStyleOverride?: React.CSSProperties
): React.ReactNode => {
  const nodeTypeClass = `ast-node ast-node-type-${sanitizeCssIdentifier(node.type)}`;
  const { className: styleClassName, style: authoredStyle } = resolveStyleRef(node.style);
  // A forced break with nothing inked after it is dropped here rather than in a
  // stylesheet: whether it is the last thing in the document is a fact about
  // document order, which no selector can ask about.
  const style = dropPointlessPageBreak(authoredStyle, node, ctx);
  const elementClassName = joinClassNames(nodeTypeClass, styleClassName);

  switch (node.type) {
    case 'document':
      return (
        <div
          key={node.id}
          id={node.id}
          className={elementClassName || undefined}
          style={rootDocumentStyleOverride ? { ...(style ?? {}), ...rootDocumentStyleOverride } : style}
        >
          {node.children.map((child) => renderNode(child, evaluation, scope, ctx))}
        </div>
      );
    case 'section': {
      const title = displayText(node.title);
      // A heading with nothing to head is omitted outright — an empty
      // "Terms & Conditions" or "Notes" section must not leave an orphan title
      // (and its spacing) on the page. Untitled sections are left alone: they
      // are layout wrappers whose box may be intentional.
      if (title && !node.children.some((child) => nodeHasVisibleContent(child, evaluation, scope, ctx))) {
        return null;
      }
      return (
        <section key={node.id} id={node.id} className={elementClassName || undefined} style={style}>
          {title ? <h2>{title}</h2> : null}
          {node.children.map((child) => renderNode(child, evaluation, scope, ctx))}
        </section>
      );
    }
    case 'stack': {
      const defaultStackStyle: React.CSSProperties = {
        display: 'flex',
        flexDirection: node.direction === 'row' ? 'row' : 'column',
        gap: '8px',
      };
      const mergedStyle: React.CSSProperties = { ...defaultStackStyle, ...(style ?? {}) };
      // A blank text line in a column takes no space: rendered, it is a zero-height item that still costs
      // the stack's gap, so optional lines (a label's custody or brand line) would eat the fixed-height
      // budget even when empty. Rows keep it: there a blank cell can be holding a position.
      const renderChildren = (childScope: RenderScope) =>
        node.children
          .filter((child) => node.direction === 'row' || child.type !== 'text' || nodeHasVisibleContent(child, evaluation, childScope, ctx))
          .map((child) => renderNode(child, evaluation, childScope, ctx));

      if (node.repeat) {
        const itemBinding = node.repeat.itemBinding;
        const repeatRows = resolveCollection(ctx.ast, node.repeat.sourceBinding.bindingId, evaluation, scope);
        return (
          <div key={node.id} id={node.id} className={elementClassName || undefined} style={mergedStyle}>
            {repeatRows.map((row, index) => {
              const iterationScope: RenderScope = {
                row,
                items: { ...(scope.items ?? {}), [itemBinding]: row },
              };
              return (
                <React.Fragment key={`${node.id}-iter-${index}`}>
                  {renderChildren(iterationScope)}
                </React.Fragment>
              );
            })}
          </div>
        );
      }

      return (
        <div key={node.id} id={node.id} className={elementClassName || undefined} style={mergedStyle}>
          {renderChildren(scope)}
        </div>
      );
    }
    case 'text': {
      const content = resolveExpressionValue(node.content, evaluation, scope, ctx);
      // Preserve authored line breaks for legacy multiline terms. The layout
      // author's own style still wins via the spread.
      return (
        <p
          key={node.id}
          id={node.id}
          className={elementClassName || undefined}
          style={{ whiteSpace: 'pre-line', ...(style ?? {}) }}
        >
          {String(content ?? '')}
        </p>
      );
    }
    case 'richText': {
      const content = resolveExpressionValue(node.content, evaluation, scope, ctx);

      if (isStructuredBlockContent(content)) {
        const html = convertBlockContentToHTML(content);
        return (
          <div
            key={node.id}
            id={node.id}
            className={elementClassName || undefined}
            style={style}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      }

      // Plain string — including an empty one — falls back to exactly what the
      // legacy `text` node emits (pre-line whitespace, empty paragraph
      // preserved). A migrated stock layout therefore reproduces the pre-change
      // PDF byte-for-byte; the converter's "[No content]" placeholder is never
      // reached.
      return (
        <p
          key={node.id}
          id={node.id}
          className={elementClassName || undefined}
          style={{ whiteSpace: 'pre-line', ...(style ?? {}) }}
        >
          {String(content ?? '')}
        </p>
      );
    }
    case 'field': {
      const value = evaluation.bindings[node.binding.bindingId];
      const formattedValue = formatTemplateFieldValue({
        value: value ?? node.emptyValue ?? '',
        format: node.format,
        currencyCode: ctx.currencyCode,
        locale: ctx.locale,
        dateFormat: ctx.dateFormat,
        displayFormat: node.displayFormat,
        valueLabels: node.valueLabels,
        t: ctx.t,
      });
      const multilineFieldAdjustments: React.CSSProperties | null = formattedValue.multiline
        ? {
            alignItems: 'flex-start',
            ...(node.borderStyle === 'none' || node.borderStyle === 'underline'
              ? {
                  padding: '0',
                }
              : null),
          }
        : null;
      const fieldStyle = {
        ...resolveFieldBorderStyle(node.borderStyle),
        ...(multilineFieldAdjustments ?? null),
        ...(style ?? {}),
      };
      const { className: labelClassName, style: labelStyle } = resolveStyleRef(node.labelStyle);
      return (
        <div key={node.id} id={node.id} className={elementClassName || undefined} style={fieldStyle}>
          {displayText(node.label) ? (
            <span className={labelClassName || undefined} style={labelStyle}>
              {displayText(node.label)}:{' '}
            </span>
          ) : null}
          <span style={formattedValue.multiline ? { whiteSpace: 'pre-line' } : undefined}>
            {formattedValue.text ?? ''}
          </span>
        </div>
      );
    }
    case 'image': {
      const source = normalizeImageSrc(resolveExpressionValue(node.src, evaluation, scope, ctx));
      // The authoring canvas can use same-origin document routes under the
      // user's session. Public URLs only enter through the server asset pass.
      const src = source && ctx.resolveImageSource
        ? ctx.resolveImageSource(source)
        : source && /^(?:data:image\/|\/api\/documents\/view\/)/i.test(source) ? source : null;
      if (!src) {
        return null;
      }
      const alt = node.alt ? resolveExpressionValue(node.alt, evaluation, scope, ctx) : '';
      return (
        <img
          key={node.id}
          id={node.id}
          className={elementClassName || undefined}
          style={style}
          src={src}
          alt={String(alt ?? '')}
        />
      );
    }
    case 'barcode': {
      if (!ctx.barcodes) {
        return (
          <div
            key={node.id}
            id={node.id}
            className={elementClassName || undefined}
            data-barcode-placeholder={node.symbology}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              minWidth: '24mm',
              minHeight: node.symbology === 'qr' ? '24mm' : '10mm',
              border: '1px dashed #9ca3af',
              color: '#6b7280',
              fontSize: '11px',
              ...(style ?? {}),
            }}
          >
            {node.symbology === 'qr' ? 'QR code' : 'Code 128'}
          </div>
        );
      }
      const svg = ctx.barcodes[node.id];
      if (!svg) {
        throw new Error(`Barcode node "${node.id}" was not rendered by the barcode prepass`);
      }
      return (
        <div
          key={node.id}
          id={node.id}
          className={elementClassName || undefined}
          style={style}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      );
    }
    case 'divider': {
      // The designer's Page Break block exports as a rule-less divider whose only job is
      // the forced break, so it is marked as one in the output — the same way every node
      // carries its `ast-node-type-*` class. No stylesheet selects it today: the one rule
      // it needs, dropping a break with nothing after it, depends on document order rather
      // than on a selector, so it is applied inline (dropPointlessPageBreak) instead.
      return (
        <hr
          key={node.id}
          id={node.id}
          className={joinClassNames(elementClassName, isPageBreakDivider(node) && 'ast-page-break') || undefined}
          style={style}
        />
      );
    }
    case 'table': {
      const rows = resolveCollection(ctx.ast, node.sourceBinding.bindingId, evaluation, scope);
      const { style: headerStyle } = resolveStyleRef(node.headerStyle);
      return (
        <table key={node.id} id={node.id} className={elementClassName || undefined} style={resolveTableStyle(style)}>
          <thead>
            <tr style={headerStyle}>
              {node.columns.map((column) => {
                const { className: colClassName, style: colStyle } = resolveStyleRef(column.style);
                const alignRight = column.format === 'currency' || column.format === 'number';
                return (
                  <th
                    key={column.id}
                    className={colClassName || undefined}
                    style={{ ...(colStyle ?? {}), ...(alignRight ? { textAlign: 'right' } : {}) }}
                  >
                    {displayText(column.header) ?? column.id}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={node.columns.length}>{displayText(node.emptyStateText) ?? ''}</td>
              </tr>
            ) : (
              rows.map((row, index) => (
                <tr key={`${node.id}-row-${index}`}>
                  {node.columns.map((column) => {
                    const rowScope = { ...scope, row, items: { ...scope.items, [node.rowBinding]: row } };
                    const { className: colClassName, style: colStyle } = resolveStyleRef(column.style);
                    const alignRight = column.format === 'currency' || column.format === 'number';
                    return (
                      <td
                        key={column.id}
                        className={colClassName || undefined}
                        style={{ ...(colStyle ?? {}), ...(alignRight ? { textAlign: 'right' } : {}) }}
                      >
                        {renderTableCellContent(column, evaluation, rowScope, ctx)}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      );
    }
    case 'dynamic-table': {
      const rows = resolveCollection(ctx.ast, node.repeat.sourceBinding.bindingId, evaluation, scope);
      const { style: dynamicHeaderStyle } = resolveStyleRef(node.headerStyle);
      return (
        <table key={node.id} id={node.id} className={elementClassName || undefined} style={resolveTableStyle(style)}>
          <thead>
            <tr style={dynamicHeaderStyle}>
              {node.columns.map((column) => {
                const { className: colClassName, style: colStyle } = resolveStyleRef(column.style);
                const alignRight = column.format === 'currency' || column.format === 'number';
                return (
                  <th
                    key={column.id}
                    className={colClassName || undefined}
                    style={{ ...(colStyle ?? {}), ...(alignRight ? { textAlign: 'right' } : {}) }}
                  >
                    {displayText(column.header) ?? column.id}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={node.columns.length}>{displayText(node.emptyStateText) ?? ''}</td>
              </tr>
            ) : (
              rows.map((row, index) => {
                const childItems = node.childRows
                  ? resolveChildItems(node.childRows, row, node.repeat.itemBinding, scope)
                  : [];
                const blankColumns = childItems.length > 0 ? node.childRows?.parentBlankColumns ?? [] : [];
                return (
                  <React.Fragment key={`${node.id}-row-${index}`}>
                    <tr className={childItems.length > 0 ? 'ast-has-child-rows' : undefined}>
                      {node.columns.map((column) => {
                        const rowScope = { ...scope, row, items: { ...scope.items, [node.repeat.itemBinding]: row } };
                        const { className: colClassName, style: colStyle } = resolveStyleRef(column.style);
                        const alignRight = column.format === 'currency' || column.format === 'number';
                        return (
                          <td
                            key={column.id}
                            className={colClassName || undefined}
                            style={{ ...(colStyle ?? {}), ...(alignRight ? { textAlign: 'right' } : {}) }}
                          >
                            {blankColumns.includes(column.id) ? '' : renderTableCellContent(column, evaluation, rowScope, ctx)}
                          </td>
                        );
                      })}
                    </tr>
                    {node.childRows
                      ? childItems.map((child, childIndex) =>
                          renderChildRow(node, node.childRows as TemplateChildRows, child, row, `${node.id}-row-${index}-child-${childIndex}`, evaluation, scope, ctx)
                        )
                      : null}
                  </React.Fragment>
                );
              })
            )}
          </tbody>
        </table>
      );
    }
    case 'totals': {
      const totalsBindingKey = `${node.sourceBinding.bindingId}.totals`;
      const totals = (evaluation.bindings[totalsBindingKey] ?? evaluation.totals) as Record<string, number>;
      return (
        <div key={node.id} id={node.id} className={elementClassName || undefined} style={style}>
          {node.rows.map((row) => {
            const raw = totals[row.id] ?? resolveExpressionValue(row.value, evaluation, scope, ctx) ?? '';
            if (row.hideWhenZero && isZeroOrEmptyTotal(raw)) {
              return null;
            }
            const { style: rowStyle } = resolveStyleRef(row.style);
            const { className: labelClassName, style: labelStyle } = resolveStyleRef(row.labelStyle);
            const emphasizeStyle = row.emphasize ? { fontWeight: 700 } : undefined;
            const mergedRowStyle = rowStyle || emphasizeStyle
              ? { ...(emphasizeStyle ?? {}), ...(rowStyle ?? {}) }
              : undefined;
            return (
              <div key={row.id} className="ast-totals-row" style={mergedRowStyle}>
                <span className={joinClassNames('ast-totals-label', labelClassName) || undefined} style={labelStyle}>
                  {displayText(row.label)}
                </span>
                <span className="ast-totals-value">{formatValue(raw, row.format, ctx, row.valueLabels)}</span>
              </div>
            );
          })}
        </div>
      );
    }
    default:
      return null;
  }
};

export interface TemplateReactRendererProps {
  resolveImageSource?: (source: string) => string | null;
  ast: TemplateAst;
  evaluation: TemplateEvaluationResult;
  /** Output of the async barcode prepass (server). Omit for placeholder rendering. */
  barcodes?: Record<string, string>;
  /**
   * The recipient's locale. Wins over `metadata.locale` for numbers, dates and
   * currency so formatting never diverges from the language of the labels.
   */
  locale?: string;
  /**
   * The recipient country's date shape. Digit order, separator and 12/24h clock
   * come from WHERE the document is addressed, never from the language it is
   * written in; omitted, the fixed system default applies.
   */
  dateFormat?: CountryDateFormat;
  t?: TemplateLabelTranslator;
}

export const TemplateAstRenderer: React.FC<TemplateReactRendererProps> = ({
  ast,
  evaluation,
  locale: localeOverride,
  dateFormat,
  barcodes,
  resolveImageSource,
  t,
}) => {
  const invoiceRecord = isRecord(evaluation.bindings.invoice) ? evaluation.bindings.invoice : {};
  const invoiceRecordUntyped = invoiceRecord as Record<string, unknown>;
  const currencyCode = String(
    invoiceRecordUntyped.currencyCode ?? invoiceRecordUntyped.currency_code ?? ast.metadata?.currencyCode ?? 'USD'
  );
  const locale = String(localeOverride ?? ast.metadata?.locale ?? 'en-US');
  const rootDocumentStyleOverride = resolveSyntheticRootDocumentStyle(ast);

  return (
    <div className="invoice-template-root">
      {renderNode(
        ast.layout,
        evaluation,
        {},
        {
          ast,
          currencyCode,
          locale,
          dateFormat: dateFormat ?? SYSTEM_DATE_FORMAT,
          barcodes,
          resolveImageSource,
          trailingNodeIds: collectTrailingNodeIds(ast.layout),
          t,
        },
        rootDocumentStyleOverride
      )}
    </div>
  );
};

export interface TemplateRenderOutput {
  html: string;
  css: string;
}

export interface TemplateRenderOptions {
  resolveImageSource?: TemplateReactRendererProps['resolveImageSource'];
  /** The recipient's locale; falls back to `metadata.locale`, then `en-US`. */
  locale?: string;
  /** The recipient country's date shape; the fixed system default when omitted. */
  dateFormat?: CountryDateFormat;
  t?: TemplateLabelTranslator;
  /** Output of renderBarcodeSvgs (barcode/prepass.server.ts). */
  barcodes?: Record<string, string>;
}

/** Resolve a value expression outside a render (used by the barcode prepass). */
export const resolveTemplateExpressionValue = (
  expression: TemplateValueExpression,
  ast: TemplateAst,
  evaluation: TemplateEvaluationResult,
  options: { locale?: string; dateFormat?: CountryDateFormat } = {}
): unknown => {
  const invoiceRecord = isRecord(evaluation.bindings.invoice) ? (evaluation.bindings.invoice as Record<string, unknown>) : {};
  const currencyCode = String(invoiceRecord.currencyCode ?? invoiceRecord.currency_code ?? ast.metadata?.currencyCode ?? 'USD');
  const locale = String(options.locale ?? ast.metadata?.locale ?? 'en-US');
  return resolveExpressionValue(expression, evaluation, {}, {
    ast,
    currencyCode,
    locale,
    dateFormat: options.dateFormat ?? SYSTEM_DATE_FORMAT,
    trailingNodeIds: new Set<string>(),
  });
};

export const renderEvaluatedTemplateAst = async (
  ast: TemplateAst,
  evaluation: TemplateEvaluationResult,
  options: TemplateRenderOptions = {}
): Promise<TemplateRenderOutput> => {
  // Next.js app router disallows static imports from react-dom/server in shared modules.
  // Use a dynamic import so this renderer remains server-only at call sites.
  const { renderToStaticMarkup } = await import('react-dom/server');
  const normalizedAst = normalizeTemplateAstFieldBorderDefaults(ast);
  return {
    html: renderToStaticMarkup(
      <TemplateAstRenderer
        ast={normalizedAst}
        evaluation={localizeTimePresentation(evaluation, options.t)}
        locale={options.locale}
        dateFormat={options.dateFormat}
        barcodes={options.barcodes}
        resolveImageSource={options.resolveImageSource}
        t={options.t}
      />
    ),
    css: buildAstCss(normalizedAst),
  };
};
