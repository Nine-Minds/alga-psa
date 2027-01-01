import type { AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import { RecordCreateDeniedError, assertWorkItemParentAllowed } from '@alga-psa/authorization/recordCreateAuthorization';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import type { IUser } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { SaveTimeEntryParams } from '../actions/timeEntrySchemas';
import { authorizeTimeEntryMutation } from './timeEntryAuthorization';

/**
 * A new entry is created for the client of its work item (S4 `work_item` resolver), so a client-restricted
 * subject cannot log time against a client outside their scope. An entry whose work item has no client
 * (ad hoc, non-billable) is the subject's own to log, exactly as such entries stay readable by their own
 * user (see timeEntryAuthorizationSql.ts); for anyone else's, the candidate has no client and a narrowed
 * subject is refused.
 */
export async function assertTimeEntryCreateInScope(
  trx: Knex.Transaction,
  tenant: string,
  actor: IUser & SubjectUserInput,
  entryUserId: string,
  entry: Pick<SaveTimeEntryParams, 'work_item_type' | 'work_item_id'>,
  requestCache?: AuthorizationRequestCache,
): Promise<void> {
  const decision = await authorizeTimeEntryMutation(trx, {
    tenant,
    user: actor,
    action: 'create',
    ownerUserId: entryUserId,
    workItemType: entry.work_item_type,
    workItemId: entry.work_item_id,
    requestCache,
  });
  if (!decision.allowed) {
    throw new RecordCreateDeniedError('time_entry', 'time entries');
  }
  // Time on a task is also work on the task's project: a subject narrowed to some projects (a seat technician's
  // shared projects) may not log it on another. No statement for a subject no resolver governs.
  await assertWorkItemParentAllowed(trx, {
    tenant, user: actor, requestCache, resolver: 'work_item', discriminator: entry.work_item_type, id: entry.work_item_id,
  }, 'time entries');
}
