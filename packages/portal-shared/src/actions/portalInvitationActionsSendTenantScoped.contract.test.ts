import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const sourcePath = resolve(__dirname, 'portalInvitationActions.ts');
const source = readFileSync(sourcePath, 'utf8');

function sectionBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return source.slice(start, end);
}

describe('portal invitation send flow tenant-scoped query contract', () => {
  it('uses structural tenant scoping for send-invitation preflight and transaction reads', () => {
    const section = sectionBetween('export const sendPortalInvitation', 'export async function verifyPortalToken');

    expect(section).toContain('tenantDb(knex, ');
    expect(section).toContain(".table('contacts");
    expect(section).toContain(".table('users");
    expect(section).toContain('const scopedDb = tenantDb(trx, tenant);');
    expect(section).toContain("scopedDb.table('tenant_companies')");
    expect(section).toContain("scopedDb.table('client_locations')");
    expect(section).toContain("scopedDb.table('clients')");

    expect(section).not.toMatch(/knex\('contacts'\)\s*[\r\n]+\s*\.where\(\{\s*tenant,/);
    expect(section).not.toMatch(/knex\('users'\)\s*[\r\n]+\s*\.where\(\{\s*tenant,/);
    expect(section).not.toMatch(/trx\('tenant_companies'\)\s*[\r\n]+\s*\.join/);
    expect(section).not.toMatch(/trx\('client_locations'\)\s*[\r\n]+\s*\.where\(\{\s*tenant,/);
    expect(section).not.toMatch(/trx\('clients'\)\s*[\r\n]+\s*\.where\(\{\s*tenant,/);
    expect(section).not.toContain("'tenant_companies.tenant': tenant");
  });

  it('passes the tenant company Portal display name to the invitation email helper', () => {
    const section = sectionBetween('export const sendPortalInvitation', 'export async function verifyPortalToken');

    expect(section).toContain('fromName: `${tenantDefaultClient.client_name} Portal`');
  });

  it('resolves the email owner through a tenant-scoped left join and relinks orphans structurally', () => {
    expect(source).toContain("const scopedDb = tenantDb(db, tenant);");
    expect(source).toContain("scopedDb.table('users as u')");
    expect(source).toContain(
      "scopedDb.tenantJoin(ownerQuery, 'contacts as c', 'u.contact_id', 'c.contact_name_id', { type: 'left' });"
    );
    expect(source).toContain("await tenantDb(db, tenant).table('users')");
    expect(source).toContain(".update({ contact_id: contactId, updated_at: db.raw('now()') });");
    expect(source).not.toMatch(/knex\('users'\)\s*[\r\n]+\s*\.where\(\{\s*tenant\s*\}\)/);
  });

  it('adopts an orphaned portal account instead of refusing the invitation', () => {
    const section = sectionBetween('export const sendPortalInvitation', 'export async function verifyPortalToken');

    expect(section).toContain('findPortalEmailOwner(trx, tenant, contact.email)');
    expect(section).toContain('classifyPortalEmailOwner(emailOwner, contactId)');
    expect(section).toContain("errorCode: 'PORTAL_USER_ALREADY_EXISTS'");
    // The relink shares the invitation transaction: a failed send must not leave
    // the account half-adopted.
    expect(section).toContain('relinkOrphanedPortalUser(trx, tenant, orphanedUserIdToRelink, contactId)');
    expect(section.indexOf('relinkOrphanedPortalUser(trx')).toBeGreaterThan(
      section.indexOf('const scopedDb = tenantDb(trx, tenant);')
    );
  });

  it('rejects shared mailbox contacts in every portal invitation entry point', () => {
    expect(source).toContain('isSharedMailboxContact(knex, tenant, params.contactId)');
    expect(source).toContain('isSharedMailboxContact(trx, tenant, contactId)');
    expect(source).toContain('assertContactIsNotSharedMailbox(trx, tenant, targetUser.contact_id)');
    expect(source).toContain("contact.contact_kind === 'shared_mailbox'");
    expect(source).toContain('isSharedMailboxContact(knex, tenant, contact.contact_name_id)');
  });
});
