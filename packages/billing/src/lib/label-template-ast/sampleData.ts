import type { LabelClass, LabelViewModel } from '@alga-psa/types';

/**
 * Representative label for designer preview. The URL is a placeholder, never a real record.
 *
 * Class-aware: a product template binds `product.*`, which the ticket sample has nothing for, so the
 * designer would otherwise preview a product label as empty lines.
 */
const buildSampleProductLabelViewModel = (): LabelViewModel => ({
  labelClass: 'product-identity',
  entityType: 'product',
  recordId: 'c4a71d0e-2f58-4ab2-9d13-8e5f6a7b4c21',
  url: 'https://psa.example.com/msp/inventory/stock?productId=c4a71d0e-2f58-4ab2-9d13-8e5f6a7b4c21',
  identifier: 'FTS-00064',
  code128Value: 'FTS-00064',
  title: 'Ubiquiti UniFi 6 Pro access point',
  clientName: null,
  detail: 'Ubiquiti',
  secondaryIdentifier: null,
  serialSuffix: null,
  product: {
    sku: 'FTS-00064',
    manufacturerBarcode: '0810084691234',
    manufacturer: 'Ubiquiti',
    vendor: 'Pax8',
    categoryLabel: 'Network hardware',
    unitOfMeasure: 'each',
    priceLine: 'USD 189.00',
    storageLocation: 'Main Warehouse',
    forLine: 'Emerald City Dental · SO-00042',
  },
  tenantClient: { name: 'Example MSP', logoUrl: null, brandText: 'Example MSP' },
  display: { assetLine: null, serialLine: null, productForLine: 'For Emerald City Dental · SO-00042' },
});

const buildSampleWorkTagViewModel = (): LabelViewModel => ({
  labelClass: 'ticket-work-tag',
  entityType: 'ticket',
  recordId: '6f1c2b1e-0b57-4a53-9d77-2f0f4d9f1a11',
  url: 'https://psa.example.com/msp/tickets/6f1c2b1e-0b57-4a53-9d77-2f0f4d9f1a11',
  identifier: 'TIC-001042',
  code128Value: 'AT-000123',
  title: 'Laptop will not power on',
  clientName: 'Emerald City Dental',
  contactName: 'Avery Johnson',
  contactPhone: '+1 (206) 555-0142',
  contactEmail: 'avery.johnson@example.com',
  detail: 'Diagnose power fault',
  secondaryIdentifier: 'AT-000123',
  serialSuffix: '7K2Q',
  assetSerialNumber: 'LAPTOP-7K2Q',
  ticketDescription: 'The laptop no longer powers on.\nPlease diagnose the power fault.',
  ticketDescriptionRichText: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'The laptop no longer powers on. ', styles: {} },
        { type: 'text', text: 'Please diagnose the power fault.', styles: { bold: true } },
      ],
    },
  ],
  // Held-equipment lines replace the reason line when present; the preview shows the common case (none) so it
  // matches the print path, which collapses the reason when custody prints.
  custodyLocation: null,
  nextAction: null,
  // Shown only by the full-page customer worksheet; the 4 x 2 in tag templates bind none of these.
  linkedAsset: {
    assetId: 'b2d4e6f6-8a0c-4c1e-9e2f-4a6a8b8c0d2d',
    name: 'Dell Latitude 5540',
    manufacturer: 'Dell',
    model: 'Latitude 5540',
    osLine: 'Windows 11 Pro 23H2',
    cpuLine: 'Intel Core i7-1365U',
    ramLine: '16 GB',
    storageLine: 'SSD 512 GB',
  },
  // Shown only by templates that bind it (the staging box label): "Box n of m".
  sequence: { n: 3, total: 5 },
  tenantClient: { name: 'Example MSP', logoUrl: null, brandText: 'Example MSP' },
  display: { assetLine: 'Asset AT-000123', serialLine: 'S/N \u20267K2Q', sequenceLine: 'Box 3 of 5' },
});

export const buildSampleLabelViewModel = (labelClass?: LabelClass): LabelViewModel =>
  labelClass === 'product-identity' ? buildSampleProductLabelViewModel() : buildSampleWorkTagViewModel();
