import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(path.resolve(__dirname, '../../../..', file), 'utf8');

describe('contact group membership', () => {
  // Being mailed about a ticket and opening it must rest on the same rows.
  it('portal access and ticket email both read the members of a group through contactGroupMembershipQuery', () => {
    const access = read('packages/authorization/src/portal/visibility.server.ts');
    const loadContactGroups = access.slice(access.indexOf('function loadContactGroups'));
    expect(loadContactGroups.slice(0, loadContactGroups.indexOf('\n}'))).toContain('contactGroupMembershipQuery(');

    const email = read('shared/lib/tickets/ticketContactGroupRecipients.ts');
    expect(email).toContain('contactGroupMembershipQuery(');
    expect(email).not.toContain('client_portal_visibility_group_contacts');
  });
});
