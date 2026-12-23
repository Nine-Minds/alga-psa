import { expect, it } from 'vitest';
import { failureReason } from '@alga-psa/jobs/lib/migrations/tenantImportStop';

it.each([
  ['ticket_comments', 'Unapplied tickets reference', 'DEPENDENCY'],
  ['time_records', 'insert or update on table "time_entries" violates foreign key constraint "x"', 'DEPENDENCY'],
  ['tickets', 'duplicate key value violates unique constraint "tickets_number"', 'DUPLICATE'],
  ['tickets', 'null value in column "board_id" of relation "tickets" violates not-null constraint', 'MISSING_VALUE'],
  ['service_policy_alerts', 'invalid input syntax for type json', 'INVALID_VALUE'],
  ['files', 'ENOENT', 'FILE'],
  ['tickets', 'worker lost', 'OTHER'],
])('states why a record of %s failed with "%s"', (entity, message, reason) => {
  expect(failureReason(entity, message)).toBe(reason);
});
