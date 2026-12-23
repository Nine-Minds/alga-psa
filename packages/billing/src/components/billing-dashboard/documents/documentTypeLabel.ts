import type { TFunction } from 'i18next';
import type { BackToKey } from '@alga-psa/ui/components/BackNav';
import { isDocumentType } from '@alga-psa/billing/lib/document-templates/registry';

/**
 * The translated name of a document type.
 *
 * The registry carries English labels ('Sales Order', 'Packing Slip') because it
 * is a pure data module with no access to i18n. Those labels get interpolated
 * into sentences — "{{type}} Layouts", "Failed to save {{type}} layout" — so
 * reading them straight from the registry puts an English noun inside a German
 * sentence once the frame is translated.
 *
 * Written as a switch of literal keys rather than a lookup table so every key is
 * statically visible to scripts/find-missing-i18n-keys.cjs; a computed
 * `t(\`...types.${type}\`)` would resolve at runtime and silently escape it.
 */
export function documentTypeLabel(documentType: string, t: TFunction): string {
  if (!isDocumentType(documentType)) {
    return t('documentTemplates.defaultTypeLabel', { defaultValue: 'Document' });
  }

  switch (documentType) {
    case 'sales-order':
      return t('documentTemplates.types.salesOrder', { defaultValue: 'Sales Order' });
    case 'packing-slip':
      return t('documentTemplates.types.packingSlip', { defaultValue: 'Packing Slip' });
    case 'pick-list':
      return t('documentTemplates.types.pickList', { defaultValue: 'Pick List' });
    case 'work-tag':
      return t('documentTemplates.types.workTag', { defaultValue: 'Work Tag / Label' });
    case 'rma-return-slip':
      return t('documentTemplates.types.rmaReturnSlip', { defaultValue: 'RMA Return Slip' });
    case 'staging-manifest':
      return t('documentTemplates.types.stagingManifest', { defaultValue: 'Packing Manifest' });
    default:
      // A type in the registry but not here: fall back to its English label
      // rather than a raw key, so a newly added type degrades gracefully.
      return t('documentTemplates.defaultTypeLabel', { defaultValue: 'Document' });
  }
}

/** The back destination naming a type's layout list: one full string per type, never "{{type}} layouts". */
export function documentLayoutsBackTo(documentType: string): BackToKey {
  switch (documentType) {
    case 'sales-order':
      return 'salesOrderLayouts';
    case 'packing-slip':
      return 'packingSlipLayouts';
    case 'pick-list':
      return 'pickListLayouts';
    case 'work-tag':
      return 'workTagLayouts';
    case 'rma-return-slip':
      return 'rmaReturnSlipLayouts';
    case 'staging-manifest':
      return 'packingManifestLayouts';
    default:
      return 'documentLayouts';
  }
}
