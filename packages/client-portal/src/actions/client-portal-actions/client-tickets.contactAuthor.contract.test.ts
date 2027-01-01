import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  return fs.readFileSync(path.resolve(__dirname, relativePath), 'utf8');
}

describe('Client portal ticket details contact authorship contract', () => {
  it('T025: includes contact author resolution map in client portal ticket details path', () => {
    expect(readSource('./client-tickets.ts')).toContain('await projectPortalTicketConversation(');

    // The projection is shared by ticket details and Service Requests.
    const source = readSource('../../lib/clientTicketConversation.server.ts');
    expect(source).toContain('const commentContactIds =');
    expect(source).toContain('comment.contact_id');
    expect(source).toContain('const contactsById =');
    expect(source).toContain('contactsById.get(commentRow.contact_id)');
  });
});
