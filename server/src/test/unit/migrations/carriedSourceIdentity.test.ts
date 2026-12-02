import { afterEach, beforeEach, expect, it } from 'vitest';
import { recordSourceTicketNumber } from '@/lib/migrations/appliers/carriedHistory';
import { ApplierContext } from '@/lib/migrations/appliers/context';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(() => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`CREATE TABLE external_entity_links (
    tenant text, link_id text, portal_visible boolean, entity_type text, entity_id text,
    ticket_id text, system text, external_id text, external_parent_id text, realm text,
    url text, title text, relationship text, actor text, external_status text,
    external_updated_at text, metadata text, created_by text);
    CREATE UNIQUE INDEX identity_unique ON external_entity_links
      (tenant, entity_type, system, external_id, COALESCE(external_parent_id, ''))
      WHERE relationship IN ('origin', 'mirror');`);
});
afterEach(async () => fixture.close());
const context = (system: string, job = 'job-a', tenant = 'tenant-a') => new ApplierContext(tenant, job, 1, 'actor', {}, {} as any, undefined, system);

it('keeps equal numbers from separate accounts/systems and rejects only the same source identity', async () => {
  const save = (system: string, namespace: string, ticket: string, job?: string, tenant?: string) =>
    recordSourceTicketNumber(fixture.db as any, context(system, job, tenant), ticket, '10421', namespace);
  expect(await save('psa-a', 'account-a', 'ticket-a')).toEqual([]);
  expect(await save('psa-a', 'account-b', 'ticket-b')).toEqual([]);
  expect(await save('psa-b', 'account-a', 'ticket-c')).toEqual([]);
  expect(await save('psa-a', 'account-a', 'ticket-d', 'new-run')).toEqual(['SOURCE_NUMBER_CONFLICT']);
  expect(await save('psa-a', 'account-a', 'ticket-e', 'new-run', 'tenant-b')).toEqual([]);
  expect(await fixture.db('external_entity_links').count({ count: '*' }).first()).toEqual({ count: 4 });
});
