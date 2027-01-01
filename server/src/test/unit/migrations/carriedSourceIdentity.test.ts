import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  carriedCommentAuthor,
  carriedTimestamp,
  importedAuthorOrganization,
  recordSourceTicketNumber,
} from '@/lib/migrations/appliers/carriedHistory';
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


it('isolates imported names from live collaborators and other jobs/tenants, and reuses on retry', async () => {
  fixture.sqlite.exec(`CREATE TABLE collaboration_actor_references (
    tenant text, actor_reference_id text, actor_tenant text, actor_user_id text,
    display_name text, organization_name text);`);
  await fixture.db('collaboration_actor_references').insert({ tenant: 'tenant-a', actor_reference_id: 'live',
    actor_tenant: 'collaborator', actor_user_id: 'real-user', display_name: 'Alex Example', organization_name: 'Example MSP' });
  const save = (job = 'job-a', tenant = 'tenant-a') => carriedCommentAuthor(fixture.db as any,
    context('psa', job, tenant), 'Alex Example', 'Example MSP');
  const first = await save();
  expect(first.actor_reference_id).not.toBe('live');
  expect(await save()).toEqual(first); // New context, same job (worker retry).
  expect((await save('job-b')).actor_reference_id).not.toBe(first.actor_reference_id);
  expect((await save('job-a', 'tenant-b')).actor_reference_id).not.toBe(first.actor_reference_id);
  expect(await fixture.db('collaboration_actor_references').count({ count: '*' }).first()).toEqual({ count: 4 });
});

it('never shows a machine source slug as an imported author’s organization', () => {
  // The package's own organization always wins.
  expect(importedAuthorOrganization('Northwind Example Dental', 'nable-msp-manager')).toBe('Northwind Example Dental');
  // Without one, the label names the system the history came from, not its slug.
  expect(importedAuthorOrganization(null, 'nable-msp-manager')).toBe('N-able MSP Manager');
  expect(importedAuthorOrganization('  ', 'connectwise-psa')).toBe('ConnectWise PSA');
  // A source with no product name of its own claims no employer at all.
  for (const system of ['csv-upload', 'something-bespoke', '', null]) {
    expect(importedAuthorOrganization(null, system)).toBe('Imported history');
  }
});

it('retains microsecond source timestamps while normalizing their timezone', () => {
  expect(carriedTimestamp('2024-01-01T09:00:00.123100-05:00')).toBe('2024-01-01T14:00:00.123100Z');
  expect(carriedTimestamp('2024-01-01T14:00:00.123900Z')).toBe('2024-01-01T14:00:00.123900Z');
});
