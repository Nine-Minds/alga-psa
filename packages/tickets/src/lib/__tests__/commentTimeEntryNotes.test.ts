import { describe, expect, it } from 'vitest';
import { commentTimeEntryNotes } from '../commentTimeEntryNotes';

const content = JSON.stringify([
  { type: 'paragraph', content: [{ type: 'text', text: 'Replaced the ', styles: {} }, { type: 'text', text: 'fuser', styles: { bold: true } }] },
]);

describe('commentTimeEntryNotes', () => {
  it.each([undefined, 'requester'] as const)('copies a comment the requester can read (audience=%s)', (audience) => {
    expect(commentTimeEntryNotes({ isInternal: false, audience, content, workDescription: 'typed' })).toBe('Replaced the fuser');
  });

  it.each([
    { isInternal: true, audience: undefined },
    { isInternal: true, audience: 'organization_private' as const },
    { isInternal: false, audience: 'shared_it' as const },
  ])('uses only the typed work description otherwise: %j', (comment) => {
    expect(commentTimeEntryNotes({ ...comment, content, workDescription: ' typed ' })).toBe('typed');
    expect(commentTimeEntryNotes({ ...comment, content })).toBeNull();
  });

  it('truncates a long comment', () => {
    const long = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'a'.repeat(3000), styles: {} }] }]);
    expect(commentTimeEntryNotes({ isInternal: false, content: long })).toHaveLength(2000);
  });
});
