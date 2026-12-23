// Preserve the original stock-units.csv column names for importers that match
// headers exactly. All other translations already have their original casing.
const csvHeaderCase = new Map([
  ['Serial number', 'Serial Number'],
  ['MAC address', 'MAC Address'],
  ['Warranty expires', 'Warranty Expires'],
  ['Unit cost', 'Unit Cost'],
  ['Número de série', 'Número de Série'],
  ['Garantia expira', 'Garantia Expira'],
]);

export function stockUnitCsvHeaders(t: (key: string, fallback: string) => string): string[] {
  return [
    t('stockUnits.columns.serialNumber', 'Serial number'),
    t('stockUnits.columns.product', 'Product'),
    t('stockUnits.columns.macAddress', 'MAC address'),
    t('common.status', 'Status'),
    t('stockUnits.columns.location', 'Location'),
    t('stockUnits.columns.client', 'Client'),
    t('stockUnits.columns.warrantyExpires', 'Warranty expires'),
    t('stockUnits.columns.unitCost', 'Unit cost'),
  ].map((label) => csvHeaderCase.get(label) ?? label);
}
