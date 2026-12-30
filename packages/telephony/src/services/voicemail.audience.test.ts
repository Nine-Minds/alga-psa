import { describe, expect, it } from 'vitest';
import { createVoicemailDocument } from './voicemail';

/**
 * S4: a system writer (no human author) stores both audience columns, and they agree. A voicemail is internal today
 * (is_client_visible = false), so it stores organization_private.
 */
describe('voicemail document audience', () => {
  it('stores audience organization_private with is_client_visible false', async () => {
    const inserted: Array<{ table: string; row: Record<string, unknown> }> = [];
    const db = {
      table: (table: string) => ({
        where: () => ({ first: async () => ({ original_name: 'vm.wav', file_size: 3, mime_type: 'audio/wav', storage_path: 'p' }) }),
        insert: async (row: Record<string, unknown>) => { inserted.push({ table, row }); },
      }),
    };
    await createVoicemailDocument(db as never, { tenant: 't', interaction_id: null } as never, 'file-1', 'owner-1');
    const document = inserted.find(i => i.table === 'documents')!.row;
    expect(document).toMatchObject({ audience: 'organization_private', is_client_visible: false });
  });
});
