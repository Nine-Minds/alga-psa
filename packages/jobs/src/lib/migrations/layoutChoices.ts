import type { tenantDb } from '@alga-psa/db';
import type { AmpWorkspaceEntity } from '@alga-psa/migration-spec';

/**
 * The layout a client, a billing profile or a quote uses is one of the tenant's own or a built-in
 * one, and the product keeps the id of either in one column. A built-in layout has another id in
 * every installation, so it travels by its code.
 */
type LayoutEntity = 'invoice_layouts' | 'quote_layouts';
const BUILT_IN: Readonly<Record<LayoutEntity, { table: string; code: string }>> = {
  invoice_layouts: { table: 'standard_invoice_templates', code: 'standard_invoice_template_code' },
  quote_layouts: { table: 'standard_quote_document_templates', code: 'standard_quote_document_template_code' },
};
export const LAYOUT_CHOICES: Readonly<Partial<Record<AmpWorkspaceEntity, LayoutEntity>>> = {
  billing_profiles: 'invoice_layouts',
  quotes: 'quote_layouts',
};

type Tables = Pick<ReturnType<typeof tenantDb>, 'table'>;

/** Codes of the built-in layouts of this installation, by id. */
export async function builtInLayoutCodes(own: Tables, layouts: LayoutEntity): Promise<Map<string, string>> {
  const { table, code } = BUILT_IN[layouts];
  const rows = await own.table(table).whereNotNull(code).select('template_id', code);
  return new Map(rows.map(row => [String(row.template_id), String(row[code])]));
}

/** This installation's id of a built-in layout. */
export async function builtInLayoutId(own: Tables, layouts: LayoutEntity, packaged: unknown): Promise<string> {
  const { table, code } = BUILT_IN[layouts];
  const row = await own.table(table).where({ [code]: String(packaged) }).first('template_id');
  if (!row) throw new Error(`This installation has no standard layout ${String(packaged)}`);
  return row.template_id;
}

/** The two forms a client's own invoice layout travels in, inside its billing extension. */
export function clientInvoiceLayout(extension: unknown): { layout: string | null; standardCode: string | null } {
  const billing = JSON.parse(String(extension ?? 'null'))?.billing;
  const layout = billing?.invoice_layout_package_record_id ?? null, standardCode = billing?.standard_invoice_layout_code ?? null;
  if ([layout, standardCode].some(value => value !== null && typeof value !== 'string') || (layout && standardCode)) throw new Error('Invalid client invoice layout');
  return { layout, standardCode };
}
