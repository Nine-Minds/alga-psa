import type { Knex } from 'knex';
import type { ApplierContext } from './apply/context';

type Target = 'projects' | 'credits' | 'financial_transactions' | 'invoices' | 'organizations' | 'invoice_payments';
const links = {
  project_id: 'projects',
  reversal_of: 'financial_transactions',
  source_credit_id: 'credits',
  source_invoice_id: 'invoices',
  transfer_from: 'organizations',
  transfer_to: 'organizations',
  // The payment row a `payment_reversal` transaction offsets. Both reversal
  // writers stamp it here under their own name, and the payment readers refuse
  // a second reversal on the strength of it.
  reversed_payment_id: 'invoice_payments',
  reversed_payment_row: 'invoice_payments',
} as const;

// Reversing an invoice depends on the exact allocation and reversal links.
// Never copy the metadata bag, which can also contain provider credentials.
export function creditProvenance(metadata: unknown, map: (entity: Target, id: string) => string) {
  const input = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
  const output: Record<string, unknown> = {};
  if (!input) return output;
  const ref = (entity: Target, id: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('Invalid financial reference');
    return map(entity, id);
  };
  for (const [field, entity] of Object.entries(links)) {
    if (input[field] != null) output[field] = ref(entity, input[field]);
  }
  if (input.project_billing_credit_kind != null) {
    if (input.project_billing_credit_kind !== 'project_deposit' || !output.project_id) {
      throw new Error('Unsupported or unlinked project deposit');
    }
    output.project_billing_credit_kind = 'project_deposit';
  }
  for (const field of ['applied_credits', 'restored_credits']) {
    if (input[field] == null) continue;
    if (!Array.isArray(input[field])) throw new Error('Malformed credit allocation');
    output[field] = input[field].map((item: { creditId: string; amount: number }) => {
      if (!Number.isSafeInteger(item.amount) || item.amount < 0) throw new Error('Invalid credit allocation amount');
      return { creditId: ref('credits', item.creditId), amount: item.amount };
    });
  }
  return output;
}

export async function nativeCreditProvenance(trx: Knex.Transaction, context: ApplierContext, extension: unknown) {
  const refs: [Target, string][] = [];
  creditProvenance(extension, (entity, id) => { refs.push([entity, id]); return id; });
  const resolved = new Map<string, string>();
  for (const [entity, id] of refs) {
    const target = await context.resolveReference(trx, entity, id);
    if (!target) throw new Error(`Missing credit history reference to ${entity}`);
    resolved.set(`${entity}:${id}`, target);
  }
  return creditProvenance(extension, (entity, id) => resolved.get(`${entity}:${id}`)!);
}
