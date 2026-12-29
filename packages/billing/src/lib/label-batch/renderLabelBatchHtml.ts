import {
  DEFAULT_INVOICE_PRINT_SETTINGS,
  customPageSizeToMm,
  matchRecordPath,
  recordUrl,
  type LabelHideableField,
  type LabelLinkedAssetInfo,
  type LabelPrintFailure,
  type LabelTenantClient,
  type LabelViewModel,
  type TemplateAst,
} from '@alga-psa/types';

import { evaluateTemplateAst, type TemplateEvaluationResult } from '../invoice-template-ast/evaluator';
import { resolveTemplatePrintSettingsFromAst } from '../invoice-template-ast/printSettings';
import { normalizeImageSrc } from '../invoice-template-ast/react-renderer';
import { renderTemplateAstFragment, type TemplateImageResolver } from '../invoice-template-ast/server-render';
import { resolveTemplateExpressionValue } from '../invoice-template-ast/react-renderer';
import { BarcodeError } from '../invoice-template-ast/barcode/constraints';
import { findBarcodeNodes } from '../invoice-template-ast/barcode/prepass.server';
import {
  LABEL_CLASS_BY_STANDARD_CODE,
  LABEL_FALLBACK_TEMPLATE_BY_CODE,
  LABEL_STANDARD_CODE_BY_CLASS,
  getStandardLabelTemplateAstByCode,
} from '../label-template-ast/standardTemplates';
import { composeLabelSheets, type ComposedLabelDocument, type RenderedLabelCell } from './composeLabelSheets';
import { LabelLayoutError, resolveCellSizeMm, resolveWorksheetDesignSizeMm, type LabelBatchLayout } from './layout';

export interface LabelPrintItem {
  viewModel: LabelViewModel;
  /**
   * A label template code for this item's label class. For a standard template it selects the AST;
   * with `templateAst` it is only the name failures are reported under (the custom template's id).
   * Defaults to the class's standard template.
   */
  templateCode?: string;
  /** A resolved tenant custom template. Already validated for the item's class by the caller. */
  templateAst?: TemplateAst;
}

export class LabelRenderError extends Error {
  /** Every record of the batch that could not be rendered (empty for request-level errors). */
  readonly failures: LabelPrintFailure[];
  constructor(message: string, failures: LabelPrintFailure[] = []) {
    super(message);
    this.name = 'LabelRenderError';
    this.failures = failures;
  }
}

function batchFailureMessage(failures: readonly LabelPrintFailure[], total: number): string {
  const lines = failures.map((f) => `Label ${f.index + 1} (${f.identifier}, ${f.templateCode}): ${f.message}`);
  const suggestions = Array.from(new Set(failures.map((f) => f.suggestedTemplateCode).filter(Boolean)));
  const head =
    failures.length === 1 && total === 1
      ? ''
      : `${failures.length} of ${total} labels cannot be printed, so none were. `;
  const tail = suggestions.length ? ` Print ${failures.length === 1 ? 'it' : 'them'} with ${suggestions.join(' or ')} instead.` : '';
  return `${head}${lines.join(' ')}${tail}`;
}

/** The QR node that breaks the label QR rule, and whether its class also allows the product SKU. */
export interface LabelQrContentViolation {
  nodeId: string;
  skuAllowed: boolean;
}

/** One wording for both the print failure and the designer's English fallback. */
export function labelQrContentMessage(violation: LabelQrContentViolation): string {
  return `A label QR code may only encode the record link${
    violation.skuAllowed ? " or the product's SKU" : ''
  }; "${violation.nodeId}" encodes something else.`;
}

/**
 * Invariant: a label QR carries only the canonical record URL — or, on a `product-identity` label, the
 * product's own SKU, which is the point of a warehouse code. A QR is scanned by whoever holds the paper,
 * so its content is bounded to what the label already says in print; a token or a secret cannot ride in it.
 *
 * Checked on the RESOLVED content, not on the template's expression: the designer authors a barcode value
 * as a path (`{{label.recordUrl}}`), a binding or interpolated text, and every one of those is fine as long
 * as what comes out is the record URL. An empty code is left to the barcode prepass, which names it.
 *
 * The designer runs the same check against the class's sample record, so a template that would be refused
 * at print time is refused where it is written instead of where it is printed.
 */
export function findDisallowedLabelQrContent(
  ast: TemplateAst,
  evaluation: TemplateEvaluationResult,
  viewModel: LabelViewModel,
  options: { locale?: string } = {}
): LabelQrContentViolation | null {
  const qrNodes = findBarcodeNodes(ast).filter((node) => node.symbology === 'qr');
  if (qrNodes.length === 0) return null;
  const sku = viewModel.labelClass === 'product-identity' ? viewModel.product?.sku ?? null : null;
  const allowed = [viewModel.url, ...(sku ? [sku] : [])];
  for (const node of qrNodes) {
    const resolved = resolveTemplateExpressionValue(node.value, ast, evaluation, options);
    const value = resolved == null ? '' : String(resolved).trim();
    if (value.length === 0 || allowed.includes(value)) continue;
    return { nodeId: node.id, skuAllowed: viewModel.labelClass === 'product-identity' };
  }
  return null;
}

/** Print-path form of the rule above: the batch fails, naming the offending QR node. */
export function assertAllowedLabelQrContent(
  ast: TemplateAst,
  evaluation: TemplateEvaluationResult,
  viewModel: LabelViewModel,
  options: { locale?: string } = {}
): void {
  const violation = findDisallowedLabelQrContent(ast, evaluation, viewModel, options);
  if (violation) throw new LabelRenderError(labelQrContentMessage(violation));
}

/**
 * The print-time text-fit check names labels by their position in the batch; this turns them into
 * per-record failures (record, ticket number, template, error code) so the caller can name each
 * ticket and skip exactly those records.
 */
export function labelTextOverflowError(
  items: readonly LabelPrintItem[],
  labelIndexes: readonly number[]
): LabelRenderError {
  const failures: LabelPrintFailure[] = labelIndexes.map((index) => {
    const item = items[index];
    if (!Number.isInteger(index) || item === undefined) {
      // The text-fit check reports positions in this batch; one outside it means the cells and items disagree.
      throw new Error(
        `Text-fit check reported label index ${index}, but the batch has ${items.length} label(s); ` +
        'the rendered cells and the print items are out of sync.'
      );
    }
    return {
      index,
      recordId: item.viewModel.recordId,
      identifier: item.viewModel.identifier,
      templateCode: item.templateCode ?? LABEL_STANDARD_CODE_BY_CLASS[item.viewModel.labelClass],
      errorCode: 'worksheetTextOverflow' as const,
      message: 'Contains text that does not fit. Adjust the layout or shorten the content before printing.',
    };
  });
  return new LabelRenderError(batchFailureMessage(failures, items.length), failures);
}

/**
 * Invariant: the label's `url` is the canonical `recordUrl` (no tokens, no secrets). Providers
 * build `url` with `recordUrl`; this re-derives it from the record type, id and the URL's own origin
 * and refuses anything else, so a provider bug cannot put a query token or fragment into a code.
 */
export function assertCanonicalLabelUrl(viewModel: LabelViewModel): void {
  const origin = /^https?:\/\/[^/?#]+/i.exec(viewModel.url)?.[0];
  const matched = matchRecordPath(viewModel.url);
  if (
    !origin ||
    !matched ||
    matched.entityType !== viewModel.entityType ||
    matched.id !== viewModel.recordId ||
    viewModel.url !== recordUrl(viewModel.entityType, viewModel.recordId, origin, matched.projectId ? { projectId: matched.projectId } : {})
  ) {
    throw new LabelRenderError('Label URL is not the canonical record URL.');
  }
}

/** Which `linkedAsset` line each worksheet spec hideable field carries. */
const SPEC_FIELD_TO_ASSET_LINE: Record<
  'assetName' | 'assetManufacturer' | 'assetModel' | 'assetOs' | 'assetCpu' | 'assetRam' | 'assetStorage',
  keyof Omit<LabelLinkedAssetInfo, 'assetId'>
> = {
  assetName: 'name',
  assetManufacturer: 'manufacturer',
  assetModel: 'model',
  assetOs: 'osLine',
  assetCpu: 'cpuLine',
  assetRam: 'ramLine',
  assetStorage: 'storageLine',
};

/**
 * Applies the worksheet spec hideable fields to the linked-asset block: each hidden field nulls its own
 * spec line, and when every spec line is hidden the whole block goes null (an empty "Asset Specifications"
 * section must not print). `assetId` never renders, so it never keeps the block alive on its own.
 */
function applySpecVisibility(
  linkedAsset: LabelLinkedAssetInfo | null,
  hidden: ReadonlySet<LabelHideableField>
): LabelLinkedAssetInfo | null {
  if (!linkedAsset) return null;
  const fields = Object.keys(SPEC_FIELD_TO_ASSET_LINE) as (keyof typeof SPEC_FIELD_TO_ASSET_LINE)[];
  if (fields.every((field) => hidden.has(field))) return null;
  if (!fields.some((field) => hidden.has(field))) return linkedAsset;
  const visible = { ...linkedAsset };
  for (const field of fields) {
    if (hidden.has(field)) visible[SPEC_FIELD_TO_ASSET_LINE[field]] = null;
  }
  return visible;
}

/**
 * The model a label template evaluates. Fields the template hides (`metadata.labelSettings.hiddenFields`)
 * are NULLED here, before evaluation, so a hidden value cannot reach the HTML even when a custom text node
 * binds it. `url` and `identifier` are not hideable (the type and the schema both exclude them). The display
 * lines ("Asset {tag}", "S/N ...{suffix}") and the brand text are derived afterwards from what remains.
 */
export function buildLabelModel(
  viewModel: LabelViewModel,
  tenantClient: LabelTenantClient | null | undefined,
  hiddenFields: readonly LabelHideableField[] = [],
  options: { worksheet?: boolean } = {}
): LabelViewModel {
  const hidden = new Set<LabelHideableField>(hiddenFields);
  const base = tenantClient ?? viewModel.tenantClient ?? null;
  const name = hidden.has('tenantName') ? null : base?.name ?? null;
  const logoUrl = hidden.has('tenantLogo') ? null : base?.logoUrl ?? null;
  const secondaryIdentifier = hidden.has('secondaryIdentifier') ? null : viewModel.secondaryIdentifier;
  const serialSuffix = hidden.has('serialSuffix') ? null : viewModel.serialSuffix;
  const custodyLocation = hidden.has('custodyLocation') ? null : viewModel.custodyLocation ?? null;
  const nextAction = hidden.has('nextAction') ? null : viewModel.nextAction ?? null;
  // Line budget: the two held-equipment lines take the work-reason and serial lines' place (the 4x2 in tag
  // has no spare height). The asset line still names the held device; its serial suffix yields. A full-page
  // worksheet (the template's own page is worksheet paper) has room for every line, so the budget never applies.
  const custodyPrints =
    options.worksheet !== true &&
    viewModel.labelClass === 'ticket-work-tag' &&
    Boolean(custodyLocation || nextAction);
  const worksheet = options.worksheet === true && viewModel.labelClass === 'ticket-work-tag';
  // Product opt-ins: price, storage location and the "For" line are off unless the template shows them.
  const product = viewModel.product
    ? {
        ...viewModel.product,
        manufacturerBarcode: hidden.has('productManufacturerBarcode') ? null : viewModel.product.manufacturerBarcode,
        vendor: hidden.has('productVendor') ? null : viewModel.product.vendor,
        categoryLabel: hidden.has('productCategory') ? null : viewModel.product.categoryLabel,
        unitOfMeasure: hidden.has('productUnitOfMeasure') ? null : viewModel.product.unitOfMeasure,
        priceLine: hidden.has('productPrice') ? null : viewModel.product.priceLine,
        storageLocation: hidden.has('productStorageLocation') ? null : viewModel.product.storageLocation,
        forLine: hidden.has('productForLine') ? null : viewModel.product.forLine,
      }
    : null;
  return {
    ...viewModel,
    title: hidden.has('title') ? null : viewModel.title,
    clientName: hidden.has('clientName') ? null : viewModel.clientName,
    detail: hidden.has('detail') || custodyPrints ? null : viewModel.detail,
    secondaryIdentifier,
    serialSuffix,
    assetSerialNumber:
      worksheet && !hidden.has('assetSerialNumber')
        ? viewModel.assetSerialNumber ?? null
        : null,
    ticketDescription:
      worksheet && !hidden.has('ticketDescription')
        ? viewModel.ticketDescription ?? null
        : null,
    ticketDescriptionRichText:
      worksheet && !hidden.has('ticketDescription')
        ? viewModel.ticketDescriptionRichText ?? viewModel.ticketDescription ?? null
        : null,
    linkedAsset: worksheet ? applySpecVisibility(viewModel.linkedAsset ?? null, hidden) : null,
    custodyLocation,
    nextAction,
    ...(viewModel.product !== undefined ? { product } : {}),
    tenantClient: base || name || logoUrl ? { name, logoUrl, brandText: logoUrl ? null : name } : null,
    display: {
      assetLine: secondaryIdentifier ? `Asset ${secondaryIdentifier}` : null,
      serialLine: serialSuffix && !custodyPrints ? `S/N \u2026${serialSuffix}` : null,
      sequenceLine: viewModel.sequence ? `Box ${viewModel.sequence.n} of ${viewModel.sequence.total}` : null,
      ...(viewModel.rma
        ? {
            rmaReturnByLine: viewModel.rma.returnBy ? `Return by ${viewModel.rma.returnBy}` : null,
            rmaTicketLine: viewModel.rma.ticketNumber ? `Ticket ${viewModel.rma.ticketNumber}` : null,
          }
        : {}),
      ...(product ? { productForLine: product.forLine ? `For ${product.forLine}` : null } : {}),
    },
  };
}

function resolveTemplateAst(item: LabelPrintItem): { ast: TemplateAst; code: string } {
  if (item.templateAst) {
    return { ast: item.templateAst, code: item.templateCode ?? 'custom' };
  }
  const code = item.templateCode ?? LABEL_STANDARD_CODE_BY_CLASS[item.viewModel.labelClass];
  if (LABEL_CLASS_BY_STANDARD_CODE[code] !== item.viewModel.labelClass) {
    throw new LabelRenderError(`Label template "${code}" does not print "${item.viewModel.labelClass}" labels.`);
  }
  const ast = getStandardLabelTemplateAstByCode(code);
  if (!ast) {
    throw new LabelRenderError(`Unknown label template "${code}".`);
  }
  return { ast, code };
}

/**
 * Render every item to one label cell (template evaluate -> async barcode prepass -> synchronous
 * shared renderer) and compose the cells into a single HTML document in input order.
 * No I/O besides the barcode libraries: no database, no browser, no side effects.
 */
export async function renderLabelBatchHtml(
  items: readonly LabelPrintItem[],
  layout: LabelBatchLayout,
  options: {
    resolveImage?: TemplateImageResolver;
    tenantClient?: LabelTenantClient | null;
    locale?: string;
  } = {}
): Promise<ComposedLabelDocument> {
  const cells: RenderedLabelCell[] = [];
  const failures: LabelPrintFailure[] = [];
  // All-or-nothing, but every item is tried so the error names EVERY record that cannot print.
  for (const [index, item] of items.entries()) {
    const templateCode = item.templateCode ?? LABEL_STANDARD_CODE_BY_CLASS[item.viewModel.labelClass];
    try {
      assertCanonicalLabelUrl(item.viewModel);
      const { ast, code } = resolveTemplateAst(item);
      const labelSettings = ast.metadata?.labelSettings;
      const worksheetSize = resolveWorksheetDesignSizeMm(item.viewModel.labelClass, ast.metadata);
      if (worksheetSize) {
        const cellSize = resolveCellSizeMm(layout);
        if (
          cellSize.widthMm >= cellSize.heightMm ||
          worksheetSize.widthMm > cellSize.widthMm + 0.05 ||
          worksheetSize.heightMm > cellSize.heightMm + 0.05
        ) {
          // The layout, not the record, is wrong: every ticket on this worksheet would fail the same
          // way, so refuse the whole batch and point at the template size instead of listing tickets.
          throw new LabelLayoutError('The selected print layout is too small for this worksheet.', {
            code: 'template-size-mismatch',
            errorCode: 'worksheetPageSize',
          });
        }
      }
      const tenantClient = options.tenantClient;
      const logoSource = labelSettings?.hiddenFields?.includes('tenantLogo') ? null : normalizeImageSrc(tenantClient?.logoUrl);
      const resolveImage = options.resolveImage;
      const resolvedLogo = logoSource && resolveImage ? await resolveImage(logoSource) : null;
      // Keep the document reference in the model. The image callback supplies
      // validated bytes only at the server's image boundary, including stored SVG.
      const party = tenantClient && resolveImage
        ? { ...tenantClient, logoUrl: resolvedLogo ? logoSource : null }
        : tenantClient;
      const model = buildLabelModel(item.viewModel, party, labelSettings?.hiddenFields, {
        worksheet: Boolean(worksheetSize),
      });
      const evaluation = evaluateTemplateAst(ast, model as unknown as Record<string, unknown>);
      assertAllowedLabelQrContent(ast, evaluation, item.viewModel, { locale: options.locale });
      // A worksheet's margin becomes its flow sheet's `@page` margin so it repeats on every continuation
      // page; the root must not pad it a second time, so the fragment renders with a zero margin. The
      // margin is the whole-pixel value the designer preview pads with, so preview and paper line up.
      const flowMarginMm = worksheetSize ? (resolveTemplatePrintSettingsFromAst(ast).marginPx * 25.4) / 96 : 0;
      const renderAst: TemplateAst = worksheetSize
        ? {
            ...ast,
            metadata: { ...ast.metadata, printSettings: { ...DEFAULT_INVOICE_PRINT_SETTINGS, ...ast.metadata?.printSettings, marginMm: 0 } },
          }
        : ast;
      let resolvedLogoForFirstUse = resolvedLogo;
      const { html, css } = await renderTemplateAstFragment(renderAst, evaluation, {
        locale: options.locale,
        resolveImage: resolveImage && (async (source) => {
          if (source === logoSource && resolvedLogoForFirstUse) {
            const logo = resolvedLogoForFirstUse;
            // The preflight charged the first image inclusion on this label.
            resolvedLogoForFirstUse = null;
            return logo;
          }
          return resolveImage(source);
        }),
      });
      const printSettings = ast.metadata?.printSettings;
      cells.push({
        html,
        css,
        designedSizeMm: worksheetSize ?? (printSettings?.customPageSize ? customPageSizeToMm(printSettings.customPageSize) : null),
        description: `Label ${index + 1} (${code})`,
        validateTextFits: Boolean(worksheetSize),
        // A worksheet prints as a flow section: a description taller than one page continues onto the
        // next page (like a regular document) instead of being clipped or refused.
        flow: Boolean(worksheetSize),
        ...(worksheetSize ? { flowMarginMm } : {}),
      });
    } catch (error) {
      if (error instanceof LabelLayoutError && error.code === 'template-size-mismatch') throw error;
      const fallback = LABEL_FALLBACK_TEMPLATE_BY_CODE[templateCode];
      failures.push({
        index,
        recordId: item.viewModel.recordId,
        identifier: item.viewModel.identifier,
        templateCode,
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof LabelLayoutError && error.errorCode ? { errorCode: error.errorCode } : {}),
        // Only a barcode the record's data cannot fit is fixed by switching template.
        ...(fallback && error instanceof BarcodeError ? { suggestedTemplateCode: fallback } : {}),
      });
    }
  }
  if (failures.length > 0) {
    throw new LabelRenderError(batchFailureMessage(failures, items.length), failures);
  }
  return composeLabelSheets(cells, layout, { title: 'Labels' });
}
