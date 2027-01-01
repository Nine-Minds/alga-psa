import type { TemplateAst } from '@alga-psa/types';

type LabelTemplateBindings = NonNullable<TemplateAst['bindings']>;
type LabelTemplateValueBindings = NonNullable<LabelTemplateBindings['values']>;

/**
 * The value bindings a label template can address. Paths resolve against `LabelViewModel`
 * (`@alga-psa/types`), which the record owners build through `LabelViewModelProvider`. One generic
 * `work-tag` document type serves every label class, so the binding catalog is the same for all.
 */
export const LABEL_TEMPLATE_VALUE_BINDINGS: LabelTemplateValueBindings = {
  recordUrl: { id: 'recordUrl', kind: 'value', path: 'url' },
  identifier: { id: 'identifier', kind: 'value', path: 'identifier', fallback: '' },
  code128Value: { id: 'code128Value', kind: 'value', path: 'code128Value', fallback: '' },
  title: { id: 'title', kind: 'value', path: 'title', fallback: '' },
  clientName: { id: 'clientName', kind: 'value', path: 'clientName', fallback: '' },
  contactName: { id: 'contactName', kind: 'value', path: 'contactName', fallback: '' },
  contactPhone: { id: 'contactPhone', kind: 'value', path: 'contactPhone', fallback: '' },
  contactEmail: { id: 'contactEmail', kind: 'value', path: 'contactEmail', fallback: '' },
  detail: { id: 'detail', kind: 'value', path: 'detail', fallback: '' },
  secondaryIdentifier: { id: 'secondaryIdentifier', kind: 'value', path: 'secondaryIdentifier', fallback: '' },
  serialSuffix: { id: 'serialSuffix', kind: 'value', path: 'serialSuffix', fallback: '' },
  assetSerialNumber: { id: 'assetSerialNumber', kind: 'value', path: 'assetSerialNumber', fallback: '' },
  ticketDescription: { id: 'ticketDescription', kind: 'value', path: 'ticketDescription', fallback: '' },
  ticketDescriptionRichText: { id: 'ticketDescriptionRichText', kind: 'value', path: 'ticketDescriptionRichText', fallback: '' },
  custodyLocation: { id: 'custodyLocation', kind: 'value', path: 'custodyLocation', fallback: '' },
  nextAction: { id: 'nextAction', kind: 'value', path: 'nextAction', fallback: '' },
  // Ticket worksheet only: the full identification of the asset the label is about, behind the asset
  // read check. The 4 x 2 in tag has no room for these; the full-page customer worksheet does.
  assetName: { id: 'assetName', kind: 'value', path: 'linkedAsset.name', fallback: '' },
  assetManufacturer: { id: 'assetManufacturer', kind: 'value', path: 'linkedAsset.manufacturer', fallback: '' },
  assetModel: { id: 'assetModel', kind: 'value', path: 'linkedAsset.model', fallback: '' },
  assetOs: { id: 'assetOs', kind: 'value', path: 'linkedAsset.osLine', fallback: '' },
  assetCpu: { id: 'assetCpu', kind: 'value', path: 'linkedAsset.cpuLine', fallback: '' },
  assetRam: { id: 'assetRam', kind: 'value', path: 'linkedAsset.ramLine', fallback: '' },
  assetStorage: { id: 'assetStorage', kind: 'value', path: 'linkedAsset.storageLine', fallback: '' },
  // Display lines derived by the renderer AFTER hidden fields are nulled ("Asset {tag}", "S/N ...{suffix}").
  assetLine: { id: 'assetLine', kind: 'value', path: 'display.assetLine', fallback: '' },
  serialLine: { id: 'serialLine', kind: 'value', path: 'display.serialLine', fallback: '' },
  // Staging box position, computed at render time: "Box n of m", and its parts.
  sequenceLine: { id: 'sequenceLine', kind: 'value', path: 'display.sequenceLine', fallback: '' },
  sequenceNumber: { id: 'sequenceNumber', kind: 'value', path: 'sequence.n', fallback: '' },
  sequenceTotal: { id: 'sequenceTotal', kind: 'value', path: 'sequence.total', fallback: '' },
  // Staging box label: "Contains client-owned equipment (n)"; empty for all-MSP boxes.
  ownershipNote: { id: 'ownershipNote', kind: 'value', path: 'ownershipNote', fallback: '' },
  // RMA work tag (C5): bench lines the generic fields have no slot for.
  rmaStatus: { id: 'rmaStatus', kind: 'value', path: 'rma.statusLabel', fallback: '' },
  rmaReturnBy: { id: 'rmaReturnBy', kind: 'value', path: 'display.rmaReturnByLine', fallback: '' },
  rmaShipping: { id: 'rmaShipping', kind: 'value', path: 'rma.shipping', fallback: '' },
  rmaTicket: { id: 'rmaTicket', kind: 'value', path: 'display.rmaTicketLine', fallback: '' },
  // Catalog product label: the internal SKU is the identity, everything else is optional detail.
  productSku: { id: 'productSku', kind: 'value', path: 'product.sku', fallback: '' },
  productBarcode: { id: 'productBarcode', kind: 'value', path: 'product.manufacturerBarcode', fallback: '' },
  productManufacturer: { id: 'productManufacturer', kind: 'value', path: 'product.manufacturer', fallback: '' },
  productVendor: { id: 'productVendor', kind: 'value', path: 'product.vendor', fallback: '' },
  productCategory: { id: 'productCategory', kind: 'value', path: 'product.categoryLabel', fallback: '' },
  productUom: { id: 'productUom', kind: 'value', path: 'product.unitOfMeasure', fallback: '' },
  productPrice: { id: 'productPrice', kind: 'value', path: 'product.priceLine', fallback: '' },
  productLocation: { id: 'productLocation', kind: 'value', path: 'product.storageLocation', fallback: '' },
  // Derived by the renderer after hidden fields are nulled ("For {client} · {order}").
  productForLine: { id: 'productForLine', kind: 'value', path: 'display.productForLine', fallback: '' },
  tenantName: { id: 'tenantName', kind: 'value', path: 'tenantClient.name', fallback: '' },
  // The standard templates' text brand line: the issuer name, but only when there is no logo to show.
  tenantBrandText: { id: 'tenantBrandText', kind: 'value', path: 'tenantClient.brandText', fallback: '' },
  tenantLogo: { id: 'tenantLogo', kind: 'value', path: 'tenantClient.logoUrl' },
};

export const buildLabelTemplateBindings = (): LabelTemplateBindings => ({
  values: { ...LABEL_TEMPLATE_VALUE_BINDINGS },
  collections: {},
});
