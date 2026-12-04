import type { LabelClass, LabelHideableField, TemplateAst } from '@alga-psa/types';
import { TEMPLATE_AST_VERSION } from '@alga-psa/types';

import { buildLabelTemplateBindings } from './bindings';

/**
 * At least one standard template per label class. Each renders ONE label cell sized for the thermal label
 * it declares in `customPageSize` (4 x 2 in for most, 2.125 x 1 in for the two small product labels);
 * the batch layer reuses the same cell for n-up sheets.
 * QR content is only the canonical record URL (binding `recordUrl`) — or, on a product label, the product's
 * own SKU (`productSku`) — never a token or a secret.
 */
export const STANDARD_LABEL_TICKET_WORK_TAG_CODE = 'standard-ticket-work-tag';
export const STANDARD_LABEL_ASSET_CODE = 'standard-asset-label';
export const STANDARD_LABEL_ASSET_CODE128_CODE = 'standard-asset-label-code128';
export const STANDARD_LABEL_STOCK_UNIT_CODE = 'standard-stock-unit-label';
export const STANDARD_LABEL_STAGING_CONTAINER_CODE = 'standard-staging-container-label';
export const STANDARD_LABEL_RMA_CODE = 'standard-rma-label';
export const STANDARD_LABEL_PRODUCT_CODE = 'standard-product-label';
export const STANDARD_LABEL_PRODUCT_CODE128_CODE = 'standard-product-label-code128';
export const STANDARD_LABEL_PRODUCT_QR_CODE = 'standard-product-label-qr';

export const LABEL_STANDARD_CODE_BY_CLASS: Record<LabelClass, string> = {
  'ticket-work-tag': STANDARD_LABEL_TICKET_WORK_TAG_CODE,
  'asset-identity': STANDARD_LABEL_ASSET_CODE,
  'stock-unit-identity': STANDARD_LABEL_STOCK_UNIT_CODE,
  'staging-container': STANDARD_LABEL_STAGING_CONTAINER_CODE,
  'rma-work-tag': STANDARD_LABEL_RMA_CODE,
  'product-identity': STANDARD_LABEL_PRODUCT_CODE,
};

/** The label class a standard code prints (used to validate a requested code against a class). */
export const LABEL_CLASS_BY_STANDARD_CODE: Record<string, LabelClass> = {
  [STANDARD_LABEL_TICKET_WORK_TAG_CODE]: 'ticket-work-tag',
  [STANDARD_LABEL_ASSET_CODE]: 'asset-identity',
  [STANDARD_LABEL_ASSET_CODE128_CODE]: 'asset-identity',
  [STANDARD_LABEL_STOCK_UNIT_CODE]: 'stock-unit-identity',
  [STANDARD_LABEL_STAGING_CONTAINER_CODE]: 'staging-container',
  [STANDARD_LABEL_RMA_CODE]: 'rma-work-tag',
  [STANDARD_LABEL_PRODUCT_CODE]: 'product-identity',
  [STANDARD_LABEL_PRODUCT_CODE128_CODE]: 'product-identity',
  [STANDARD_LABEL_PRODUCT_QR_CODE]: 'product-identity',
};

/**
 * Where a record that one template refuses can still print. The Code 128 asset label refuses tags longer
 * than ~29 characters (RMM-imported tags run to ~40); the QR-only asset label prints any tag. Likewise the
 * 2.125 x 1 in product barcode label refuses SKUs longer than ~12 characters, and the QR label prints them.
 */
export const LABEL_FALLBACK_TEMPLATE_BY_CODE: Record<string, string> = {
  [STANDARD_LABEL_ASSET_CODE128_CODE]: STANDARD_LABEL_ASSET_CODE,
  [STANDARD_LABEL_PRODUCT_CODE128_CODE]: STANDARD_LABEL_PRODUCT_QR_CODE,
  [STANDARD_LABEL_PRODUCT_CODE]: STANDARD_LABEL_PRODUCT_QR_CODE,
};

const cloneAst = (ast: TemplateAst): TemplateAst => JSON.parse(JSON.stringify(ast)) as TemplateAst;

type Node = Record<string, unknown>;

/**
 * A label is a fixed-size cell, so no text may run past its column: every line wraps at any character
 * (an RMM asset tag such as `levelio:Z2lkOi8v...` has no break opportunities), and a block capped with
 * `maxHeight` clips at the cap instead of spilling into the next line or off the label.
 */
const text = (id: string, bindingId: string, inline: Record<string, unknown>): Node => ({
  id,
  type: 'text',
  content: { type: 'binding', bindingId },
  style: {
    inline: {
      margin: '0',
      overflowWrap: 'anywhere',
      ...(inline.maxHeight ? { overflow: 'hidden' } : {}),
      ...inline,
    },
  },
});

/**
 * `bindingId` is `recordUrl` for every class but `product-identity`, where `productSku` is also allowed
 * (a warehouse scanner looks a product up by SKU). The renderer re-checks the allowlist; nothing else may
 * ever reach a label QR.
 */
const qr = (id: string, size: string, bindingId = 'recordUrl'): Node => ({
  id,
  type: 'barcode',
  symbology: 'qr',
  value: { type: 'binding', bindingId },
  style: { inline: { width: size, height: size, flexShrink: '0' } },
});

/**
 * 11 modules per character + 55 at the 0.25 mm minimum module: 95 mm holds ~29 characters, 48 mm ~12.
 * A value too long for the declared width is a per-record failure with a suggested wider template.
 */
const code128 = (id: string, widthMm = 95, heightMm = 9, bindingId = 'code128Value'): Node => ({
  id,
  type: 'barcode',
  symbology: 'code128',
  value: { type: 'binding', bindingId },
  style: { inline: { width: `${widthMm}mm`, height: `${heightMm}mm`, flexShrink: '0' } },
});

/**
 * The issuer logo (inlined as a `data:` URL by the PDF service). It renders nothing when the tenant has no
 * logo or the logo could not be read, and it collapses the text brand line (`tenantBrandText`).
 */
const logo = (id: string, heightMm: number, extra: Record<string, unknown> = {}): Node => ({
  id,
  type: 'image',
  src: { type: 'binding', bindingId: 'tenantLogo' },
  alt: { type: 'binding', bindingId: 'tenantName' },
  style: {
    inline: {
      height: `${heightMm}mm`,
      maxWidth: '100%',
      objectFit: 'contain',
      objectPosition: 'left',
      flexShrink: '0',
      ...extra,
    },
  },
});

const brandLine = (): Node =>
  text('brand', 'tenantBrandText', { fontSize: '8px', lineHeight: 1.2, maxHeight: '9.6px', color: '#4b5563' });

interface LabelAstOptions {
  /** The thermal label this cell is designed for; the batch layer prints one per page at this size. */
  pageSize?: { width: number; height: number; unit: string };
  /** Print margin the shared renderer pads the root by; every shipped label keeps the 3 mm default. */
  marginMm?: number;
  /** Fields the label is shipped with but does not show; a tenant clone only unticks the box. */
  hiddenFields?: LabelHideableField[];
}

/** The template wrapper every standard label shares: name, page size, bindings catalog, one content node. */
const labelAst = (name: string, content: Node, options: LabelAstOptions = {}): TemplateAst =>
  ({
    kind: 'invoice-template-ast',
    version: TEMPLATE_AST_VERSION,
    metadata: {
      templateName: name,
      printSettings: {
        paperPreset: 'Letter',
        marginMm: options.marginMm ?? 3,
        customPageSize: options.pageSize ?? { width: 4, height: 2, unit: 'in' },
      },
      ...(options.hiddenFields?.length ? { labelSettings: { hiddenFields: options.hiddenFields } } : {}),
    },
    bindings: buildLabelTemplateBindings(),
    layout: { id: 'root', type: 'document', children: [content] },
  }) as unknown as TemplateAst;

/**
 * Printable area of the 4 x 2 in cell is 95.6 x 44.8 mm (marginMm 3). Without a footer the content is
 * one 44 mm row. With a footer (full-width Code 128) the layout is a 40 mm column: a 28 mm text+QR row,
 * 2 mm gap, the 9 mm footer, leaving ~5 mm of whitespace below the bars.
 */
const label = (
  name: string,
  left: Node[],
  right: Node[],
  footer: Node[] = [],
  textGap = '1mm',
  options: LabelAstOptions = {}
): TemplateAst => {
  const row: Node = {
    id: footer.length ? 'label-row' : 'label',
    type: 'stack',
    direction: 'row',
    style: {
      inline: {
        gap: '3mm',
        alignItems: 'center',
        justifyContent: 'space-between',
        height: footer.length ? '28mm' : '44mm',
      },
    },
    children: [
      { id: 'label-text', type: 'stack', direction: 'column', style: { inline: { gap: textGap, flex: '1 1 0', minWidth: '0' } }, children: left },
      { id: 'label-code', type: 'stack', direction: 'column', style: { inline: { gap: '1mm', alignItems: 'center' } }, children: right },
    ],
  };
  const content: Node = footer.length
    ? {
        id: 'label',
        type: 'stack',
        direction: 'column',
        style: { inline: { gap: '2mm', height: '40mm' } },
        children: [row, ...footer],
      }
    : row;
  return labelAst(name, content, options);
};

/**
 * Free text (names, titles, reasons) is capped at whole lines so a long value never pushes the label past
 * its 44 mm printable height. Identifiers are never capped: they wrap at any character (an RMM tag of 39
 * characters takes three lines at 22 px in the 58 mm text column) and the caps leave room for that.
 */
const lines = (count: number, fontPx: number, lineHeight: number) => ({
  fontSize: `${fontPx}px`,
  lineHeight,
  maxHeight: `${(count * fontPx * lineHeight).toFixed(1)}px`,
});

const identifier = (id: string, fontPx: number): Node =>
  text(id, 'identifier', { fontSize: `${fontPx}px`, fontWeight: 800, fontFamily: '"JetBrains Mono", monospace', lineHeight: 1.1 });

const buildTicketWorkTag = (): TemplateAst =>
  label(
    'Standard Ticket Work Tag',
    [
      brandLine(),
      text('client', 'clientName', { ...lines(1, 13, 1.15), fontWeight: 700 }),
      text('item', 'title', lines(2, 11, 1.2)),
      identifier('ticket-number', 20),
      text('reason', 'detail', { ...lines(1, 10, 1.2), color: '#374151' }),
      // Held client equipment (custody): one line each, collapsing when empty so a tag with no equipment is unchanged.
      text('custody-location', 'custodyLocation', { ...lines(1, 10, 1.2), fontWeight: 700 }),
      text('next-action', 'nextAction', { ...lines(1, 9, 1.2), color: '#374151' }),
      text('asset', 'assetLine', { fontSize: '10px', lineHeight: 1.2, fontFamily: '"JetBrains Mono", monospace' }),
      text('serial', 'serialLine', { ...lines(1, 9, 1.2), color: '#4b5563', fontFamily: '"JetBrains Mono", monospace' }),
    ],
    // Logo above the QR (like the asset label) so the worst-case text column keeps its full height.
    [logo('logo', 6, { objectPosition: 'center' }), qr('qr', '34mm')],
    [],
    '0.5mm',
  );

const buildAssetLabel = (name: string, withCode128: boolean): TemplateAst =>
  label(
    name,
    [
      brandLine(),
      identifier('asset-tag', 22),
      // With the Code 128 footer the text+QR row is 28 mm: one line each for name and client.
      text('asset-name', 'title', { ...lines(withCode128 ? 1 : 2, 12, 1.2), fontWeight: 600 }),
      text('client', 'clientName', lines(withCode128 ? 1 : 2, 11, 1.2)),
    ],
    // The logo sits above the QR so the text column keeps its full height; the Code 128 variant has a
    // 28 mm row, so its QR shrinks to leave room for a 4 mm logo.
    [logo('logo', withCode128 ? 4 : 8, { objectPosition: 'center' }), qr('qr', withCode128 ? '23mm' : '34mm')],
    withCode128 ? [code128('code128')] : [],
  );

const buildStockUnitLabel = (): TemplateAst =>
  label(
    'Standard Stock Unit Label',
    [
      brandLine(),
      text('product', 'title', { ...lines(2, 13, 1.2), fontWeight: 700 }),
      identifier('unit-code', 18),
      text('serial', 'serialSuffix', { ...lines(1, 11, 1.2), fontFamily: '"JetBrains Mono", monospace' }),
      text('detail', 'detail', { ...lines(2, 10, 1.2), color: '#374151' }),
    ],
    [qr('qr', '34mm')],
  );

/**
 * A project staging box (C6): who and what it is for, a large "Box n of m", the box identifier and its
 * Code 128, and the QR of the box's record URL.
 */
const buildStagingContainerLabel = (): TemplateAst =>
  label(
    'Standard Staging Box Label',
    [
      brandLine(),
      text('client', 'clientName', { ...lines(1, 12, 1.15), fontWeight: 700 }),
      text('project', 'title', lines(1, 11, 1.2)),
      text('task', 'detail', { ...lines(1, 10, 1.2), color: '#374151' }),
      text('box-position', 'sequenceLine', { fontSize: '20px', fontWeight: 800, lineHeight: 1.1 }),
      identifier('box-identifier', 13),
    ],
    [logo('logo', 4, { objectPosition: 'center' }), qr('qr', '23mm')],
    [code128('code128')],
    '0.5mm',
  );

/**
 * An RMA bench tag (C5): RMA number large, who and what is going back, vendor and reference, status with the
 * return-by date, the latest carrier and tracking, and the originating ticket. QR = the RMA record URL.
 * Line budget on the 44 mm cell (no text brand line, the logo sits above the QR): ~154 px worst case.
 */
const buildRmaLabel = (): TemplateAst =>
  label(
    'Standard RMA Label',
    [
      text('client', 'clientName', { ...lines(1, 12, 1.15), fontWeight: 700 }),
      identifier('rma-number', 20),
      text('item', 'title', { ...lines(1, 11, 1.2), fontWeight: 600 }),
      text('vendor', 'detail', { ...lines(1, 10, 1.2), color: '#374151' }),
      text('status', 'rmaStatus', { ...lines(1, 10, 1.2), fontWeight: 700 }),
      text('return-by', 'rmaReturnBy', { ...lines(1, 9, 1.2), color: '#374151' }),
      text('shipping', 'rmaShipping', { ...lines(1, 9, 1.2), fontFamily: '"JetBrains Mono", monospace' }),
      text('asset', 'assetLine', { ...lines(1, 9, 1.2), fontFamily: '"JetBrains Mono", monospace' }),
      text('serial', 'serialLine', { ...lines(1, 9, 1.2), color: '#4b5563', fontFamily: '"JetBrains Mono", monospace' }),
      text('ticket', 'rmaTicket', { ...lines(1, 9, 1.2), color: '#4b5563' }),
    ],
    [logo('logo', 6, { objectPosition: 'center' }), qr('qr', '34mm')],
    [],
    '0.4mm',
  );

/**
 * Catalog product labels. Three shipped templates on two label sizes, all keyed on the INTERNAL SKU
 * (never the manufacturer GTIN): tenants clone them in the designer for other sizes and fields.
 *
 * The three opt-in lines — price, storage location, "For" — are present but listed in
 * `labelSettings.hiddenFields`, so a tenant who wants one only unticks the box instead of drawing a node.
 */
const PRODUCT_OPT_IN_FIELDS: LabelHideableField[] = ['productPrice', 'productStorageLocation', 'productForLine'];

const productOptIns = (fontPx: number): Node[] => [
  text('product-price', 'productPrice', { ...lines(1, fontPx, 1.2), fontWeight: 700 }),
  text('product-location', 'productLocation', { ...lines(1, fontPx, 1.2), color: '#374151' }),
  text('product-for', 'productForLine', { ...lines(1, fontPx, 1.2), color: '#4b5563' }),
];

/** 4 x 2 in, the class default: logo, name, both codes and the SKU — the existing label family's shape. */
const buildProductLabel = (): TemplateAst =>
  label(
    'Standard Product Label',
    [
      brandLine(),
      text('product-name', 'title', { ...lines(1, 12, 1.2), fontWeight: 700 }),
      identifier('product-sku', 16),
      text('product-manufacturer', 'detail', { ...lines(1, 9, 1.2), color: '#374151' }),
      ...productOptIns(9),
    ],
    [logo('logo', 4, { objectPosition: 'center' }), qr('qr', '23mm')],
    [code128('code128')],
    '0.3mm',
    { hiddenFields: PRODUCT_OPT_IN_FIELDS },
  );

/**
 * Both small product labels print on the stock the requester standardised on: a DYMO 1976411 durable
 * poly label, 2.125 x 1 in (54 x 25.4 mm). At the shared 3 mm margin the printable area is 48 x 19.4 mm.
 */
const PRODUCT_SMALL_PAGE_SIZE = { width: 2.125, height: 1, unit: 'in' };

/**
 * 2.125 x 1 in, the ticket's own layout: product name over a centred Code 128 of the SKU with the
 * SKU in text beneath. No QR, no logo.
 *
 * The content column is 19 mm of the 19.4 mm printable height:
 * name (2 lines, 9 px) 20.7 px + 0.5 mm + bars 7 mm + 0.5 mm + SKU (10 px) 11 px = ~16.4 mm.
 * The 48 mm bars hold a 12-character SKU at the 0.25 mm minimum module (more when the SKU ends in a run
 * of digits, which Code 128 packs two to a symbol: `FTS-00064` needs only 143 of the 192 modules
 * available); a longer SKU fails per record with the QR template suggested.
 */
const buildProductCode128Label = (): TemplateAst =>
  labelAst(
    'Standard Product Label (Code 128)',
    {
      id: 'label',
      type: 'stack',
      direction: 'column',
      style: { inline: { gap: '0.5mm', height: '19mm', alignItems: 'center', justifyContent: 'center' } },
      children: [
        text('product-name', 'title', { ...lines(2, 9, 1.15), fontWeight: 700, textAlign: 'center', width: '100%' }),
        code128('code128', 48, 7),
        text('product-sku', 'identifier', {
          fontSize: '10px',
          fontWeight: 800,
          lineHeight: 1.1,
          textAlign: 'center',
          width: '100%',
          fontFamily: '"JetBrains Mono", monospace',
        }),
        ...productOptIns(7),
      ],
    },
    {
      pageSize: PRODUCT_SMALL_PAGE_SIZE,
      hiddenFields: PRODUCT_OPT_IN_FIELDS,
    },
  );

/**
 * 2.125 x 1 in on the same stock: a QR of the product's record URL beside the name and SKU. The QR is
 * 18 mm, which leaves 0.32 mm a module even for a 124-character hosted record URL, and the text column
 * takes the remaining ~28 mm, so the name gets three lines where the barcode label has room for two.
 */
const buildProductQrLabel = (): TemplateAst =>
  labelAst(
    'Standard Product Label (QR)',
    {
      id: 'label',
      type: 'stack',
      direction: 'row',
      style: { inline: { gap: '2mm', height: '19mm', alignItems: 'center', justifyContent: 'space-between' } },
      children: [
        {
          id: 'label-text',
          type: 'stack',
          direction: 'column',
          style: { inline: { gap: '0.5mm', flex: '1 1 0', minWidth: '0' } },
          children: [
            text('product-name', 'title', { ...lines(3, 8, 1.15), fontWeight: 700 }),
            identifier('product-sku', 11),
            ...productOptIns(7),
          ],
        },
        { id: 'label-code', type: 'stack', direction: 'column', style: { inline: { gap: '1mm', alignItems: 'center' } }, children: [qr('qr', '18mm')] },
      ],
    },
    {
      pageSize: PRODUCT_SMALL_PAGE_SIZE,
      hiddenFields: PRODUCT_OPT_IN_FIELDS,
    },
  );

export const STANDARD_LABEL_TEMPLATE_ASTS: Record<string, TemplateAst> = {
  [STANDARD_LABEL_TICKET_WORK_TAG_CODE]: buildTicketWorkTag(),
  [STANDARD_LABEL_ASSET_CODE]: buildAssetLabel('Standard Asset Label', false),
  [STANDARD_LABEL_ASSET_CODE128_CODE]: buildAssetLabel('Standard Asset Label with Code 128', true),
  [STANDARD_LABEL_STOCK_UNIT_CODE]: buildStockUnitLabel(),
  [STANDARD_LABEL_STAGING_CONTAINER_CODE]: buildStagingContainerLabel(),
  [STANDARD_LABEL_RMA_CODE]: buildRmaLabel(),
  [STANDARD_LABEL_PRODUCT_CODE]: buildProductLabel(),
  [STANDARD_LABEL_PRODUCT_CODE128_CODE]: buildProductCode128Label(),
  [STANDARD_LABEL_PRODUCT_QR_CODE]: buildProductQrLabel(),
};

export const getStandardLabelTemplateAstByCode = (code: string): TemplateAst | null => {
  const ast = STANDARD_LABEL_TEMPLATE_ASTS[code];
  return ast ? cloneAst(ast) : null;
};
