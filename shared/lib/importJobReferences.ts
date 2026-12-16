import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

// On the Citus chain both import_jobs keys are NO ACTION. A shard delete
// cannot see them. Check the actual deleted IDs before committing, so a
// concurrent change to a history filter cannot leave a dangling reference.
export async function checkImportJobReferences(
  trx: Knex.Transaction,
  tenant: string,
  column: 'job_id' | 'source_document_association_id',
  deletedIds: string[],
) {
  if (!deletedIds.length) return;
  const reference = await tenantDb(trx, tenant).table('import_jobs')
    .whereRaw('?? = ANY(?::uuid[])', [column, deletedIds])
    .first('import_job_id');
  if (reference) {
    const constraint = column === 'job_id' ? 'import_jobs_tenant_job_id_foreign' : 'import_jobs_source_doc_assoc_foreign';
    throw Object.assign(new Error(`Delete violates foreign key constraint "${constraint}"`), { code: '23503', constraint });
  }
}
