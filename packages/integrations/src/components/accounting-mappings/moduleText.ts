import { AUTOMATIC_DISCOUNT_MAPPING_ID } from '@alga-psa/types';

export type ModuleTranslate = (key: string, options?: Record<string, unknown>) => string;

/**
 * Resolves a key against the caller's translator, falling back to the English
 * default when a module is built without one (the Playwright and unit harnesses
 * construct modules directly).
 */
export function translate(
  t: ModuleTranslate | undefined,
  key: string,
  defaultValue: string,
  vars?: Record<string, unknown>
): string {
  return t ? t(key, { defaultValue, ...vars }) : interpolate(defaultValue, vars);
}

function interpolate(template: string, vars?: Record<string, unknown>): string {
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name) =>
    name in vars ? String(vars[name]) : match
  );
}

type MappingNames = { algaName?: string; externalName?: string };

/** Confirmation text for deleting a mapping, naming whichever sides are known. */
export function deleteMappingMessage(t: ModuleTranslate | undefined, { algaName, externalName }: MappingNames): string {
  if (algaName && externalName) {
    return translate(t, 'integrations.accounting.modules.deleteMessage.both', 'Delete mapping for {{algaName}} ↔ {{externalName}}?', { algaName, externalName });
  }
  if (algaName) {
    return translate(t, 'integrations.accounting.modules.deleteMessage.algaOnly', 'Delete mapping for {{algaName}}?', { algaName });
  }
  if (externalName) {
    return translate(t, 'integrations.accounting.modules.deleteMessage.externalOnly', 'Delete mapping ↔ {{externalName}}?', { externalName });
  }
  return translate(t, 'integrations.accounting.modules.deleteMessage.unnamed', 'Delete mapping?');
}

/** Same as {@link deleteMappingMessage}, with the warning that it cannot be undone. */
export function deleteMappingPermanentlyMessage(t: ModuleTranslate | undefined, { algaName, externalName }: MappingNames): string {
  if (algaName && externalName) {
    return translate(t, 'integrations.accounting.modules.deletePermanentlyMessage.both', 'Delete mapping for {{algaName}} ↔ {{externalName}}? This action cannot be undone.', { algaName, externalName });
  }
  if (algaName) {
    return translate(t, 'integrations.accounting.modules.deletePermanentlyMessage.algaOnly', 'Delete mapping for {{algaName}}? This action cannot be undone.', { algaName });
  }
  if (externalName) {
    return translate(t, 'integrations.accounting.modules.deletePermanentlyMessage.externalOnly', 'Delete mapping ↔ {{externalName}}? This action cannot be undone.', { externalName });
  }
  return translate(t, 'integrations.accounting.modules.deletePermanentlyMessage.unnamed', 'Delete mapping? This action cannot be undone.');
}

export function deleteDiscountMappingMessage(t: ModuleTranslate | undefined, { externalName }: MappingNames): string {
  return externalName
    ? translate(t, 'integrations.accounting.modules.deleteDiscountMessage.named', 'Delete the discount mapping ↔ {{externalName}}? Invoices with automatic discounts will not export until a new one is added.', { externalName })
    : translate(t, 'integrations.accounting.modules.deleteDiscountMessage.unnamed', 'Delete the discount mapping? Invoices with automatic discounts will not export until a new one is added.');
}

/** The one Alga entity a discount mapping can point at. */
export function discountOptions(t: ModuleTranslate | undefined): Array<{ id: string; name: string }> {
  return [
    {
      id: AUTOMATIC_DISCOUNT_MAPPING_ID,
      name: translate(t, 'integrations.accounting.modules.alga.automaticDiscounts', 'Automatic contract discounts')
    }
  ];
}

/** A catalog entry as the pickers show it: products are marked, the SKU follows the name. */
export function serviceOptionName(
  t: ModuleTranslate | undefined,
  service: { service_name: string; item_kind?: string; sku?: string | null }
): string {
  const name = service.sku ? `${service.service_name} (${service.sku})` : service.service_name;
  return service.item_kind === 'product'
    ? translate(t, 'integrations.accounting.modules.alga.product', '[Product] {{name}}', { name })
    : name;
}
