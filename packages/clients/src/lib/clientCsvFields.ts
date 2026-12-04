/**
 * Truthy spellings a CSV boolean column may use.
 *
 * Spreadsheet exports are not consistent: Excel writes TRUE, Google Sheets
 * writes TRUE or Yes, hand-edited files use y/1/true in any casing. Accepting
 * only the exact strings `'true'` and `'Yes'` silently imports every other
 * spelling as false — which for `is_tax_exempt` means an exempt client starts
 * being taxed.
 */
const TRUTHY_CSV_VALUES = new Set(['true', 't', 'yes', 'y', '1']);

/**
 * Interpret a CSV cell as a boolean.
 *
 * Anything not recognised as truthy is false, which keeps the column's existing
 * "absent means no" contract for blank cells and unexpected text.
 */
export function parseClientCsvBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value !== 'string') return false;

  return TRUTHY_CSV_VALUES.has(value.trim().toLowerCase());
}

/**
 * Shape one mapped CSV row into the payload the client import dialog sends to
 * `importClientsFromCSV`.
 *
 * `auto_invoice` is a billing column. It is included only when the CSV maps it:
 * defaulting an unmapped column to `false` made every "update existing" row
 * switch auto-invoicing off, and for a user without `billing:update` it made an
 * ordinary update (notes, website) of an auto-invoiced client fail as a billing
 * change. The import action already treats an absent field as "leave alone" and
 * defaults it to false only when creating a client.
 */
export function buildClientImportRow(mappedData: Record<string, any>): Record<string, any> {
  const row: Record<string, any> = {
    ...mappedData,
    client_name: mappedData.client_name,
    is_inactive: mappedData.is_inactive ? mappedData.is_inactive.toLowerCase() === 'true' : false,
    is_tax_exempt: mappedData.is_tax_exempt ? mappedData.is_tax_exempt.toLowerCase() === 'true' : false,
    credit_limit: mappedData.credit_limit ? Number(mappedData.credit_limit) : undefined,
  };
  if (mappedData.auto_invoice !== undefined && mappedData.auto_invoice !== null && mappedData.auto_invoice !== '') {
    row.auto_invoice = String(mappedData.auto_invoice).toLowerCase() === 'true';
  } else {
    delete row.auto_invoice;
  }
  return row;
}
