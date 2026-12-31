import { beforeEach, describe, expect, it, vi } from 'vitest';

const liveSeatClientId = vi.hoisted(() => vi.fn());
vi.mock('@shared/lib/humanWork/seatAssigneeAudience', () => ({ liveSeatClientId }));
// The real module loads the UI stack; only its pure target list is used here.
vi.mock('../src/lib/documentPermissions', () => ({
  getDocumentUploadTargets: (target: Record<string, string | undefined>) =>
    Object.entries({ ticket: target.ticketId, client: target.clientId, asset: target.assetId })
      .filter(([, entityId]) => Boolean(entityId))
      .map(([entityType, entityId]) => ({ entityType, entityId })),
}));

import { seatHomeClientForUnattachedDocument } from '../src/lib/seatDocumentHome';

const trx = {} as never;
const seatTech = { user_id: 'tech-1', user_type: 'internal', tenant: 't' } as never;

describe('seatHomeClientForUnattachedDocument', () => {
  beforeEach(() => {
    liveSeatClientId.mockReset().mockResolvedValue('client-own');
  });

  it('files a live seat technician\'s unattached document under their own client', async () => {
    await expect(seatHomeClientForUnattachedDocument(trx, 't', seatTech, {})).resolves.toBe('client-own');
    expect(liveSeatClientId).toHaveBeenCalledWith(trx, 't', seatTech);
  });

  it('leaves anyone who is not a live seat technician unattached', async () => {
    liveSeatClientId.mockResolvedValue(null);
    await expect(seatHomeClientForUnattachedDocument(trx, 't', seatTech, {})).resolves.toBeNull();
  });

  it('never looks up a document that already names a target, a comment draft, or a client portal user', async () => {
    await expect(seatHomeClientForUnattachedDocument(trx, 't', seatTech, { ticketId: 'ticket-1' })).resolves.toBeNull();
    await expect(seatHomeClientForUnattachedDocument(trx, 't', seatTech, { commentAttachmentDraft: true })).resolves.toBeNull();
    await expect(seatHomeClientForUnattachedDocument(trx, 't', { user_id: 'c', user_type: 'client' } as never, {})).resolves.toBeNull();
    expect(liveSeatClientId).not.toHaveBeenCalled();
  });
});
