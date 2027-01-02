/**
 * Invoices whose tax is calculated by an external tax provider may have lines
 * across many jurisdictions or no Alga tax_region at all. Each accounting realm
 * carries one `tax_code` mapping keyed by this fixed id so exports attach the
 * configured accounting tax code without requiring per-region mappings.
 */
export const PROVIDER_TAX_MAPPING_ENTITY_TYPE = 'tax_code';
export const PROVIDER_TAX_MAPPING_ID = 'provider_tax';
