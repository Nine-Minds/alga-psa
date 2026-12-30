/**
 * Type-level test (compiled by `tsc -p packages/documents`, never executed): a document update writes either no
 * audience column or the complete `audienceColumns()` pair, never one column alone.
 */
import type { Knex } from 'knex';
import { audienceColumns } from '@shared/lib/documentCreationAudience';
import Document from './document';

declare const trx: Knex.Transaction;
declare const id: string;

export async function documentUpdateAudienceTypeContract(): Promise<void> {
  // @ts-expect-error a bare is_client_visible is half an audience pair
  await Document.update(trx, id, { is_client_visible: true });
  // @ts-expect-error a bare audience is half an audience pair
  await Document.update(trx, id, { audience: 'requester' });

  await Document.update(trx, id, { document_name: 'no audience columns' });
  await Document.update(trx, id, { document_name: 'with pair', ...audienceColumns('requester') });
}
