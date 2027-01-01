import { describe, expect, it, vi } from 'vitest';
import { createCoManagedSharedTicketDataSource } from '@/lib/co-managed/sharedTicketDataSource';
import { buildSharedTicketData } from '@/lib/co-managed/sharedTicketData';

const summary = { revision: 1, resource: { tenant: 't1', relationshipId: 'r1', kind: 'ticket' as const, id: 'tk1' },
  fields: { ticket_number: 'T-1', title: 'Printer', status: { tenant: 't1', kind: 'status' as const, id: 's1', name: 'Open' } } };

describe('co-managed shared ticket data source', () => {
  const source = createCoManagedSharedTicketDataSource(summary, '/back');
  it('is read-only with no optional sections', () => {
    expect(source.screen.readOnly).toBe(true);
    expect(Object.values(source.capabilities).every(v => v === false)).toBe(true);
    expect(source.boundTicketId).toBe('tk1');
  });
  it('sends the back control to the customer ticket list and names it', () => {
    expect(source.screen.backHref).toBe('/back');
    expect(source.screen.backTo).toBe('customerTickets');
  });
  it('serves only the bound ticket and no comments', async () => {
    expect(await source.ticket.getTicketById('tk1')).toMatchObject({ ticket_id: 'tk1', title: 'Printer', status_name: 'Open' });
    expect(await source.ticket.getTicketById('other')).toBeNull();
    expect(await source.comments.findCommentsByTicketId('tk1')).toEqual([]);
  });
  it('refuses every write', () => {
    expect(() => (source.ticket.updateTicket as any)()).toThrow(/read-only/);
    expect(() => (source.comments.createComment as any)()).toThrow(/read-only/);
  });
});

describe('co-managed shared ticket data source write path', () => {
  const build = (results: Array<{ ok: true } | { ok: false; code: string }>) => {
    const save = vi.fn(async () => results.shift() ?? { ok: true as const });
    let n = 0;
    const checkClosure = vi.fn().mockResolvedValue({ wouldClose: false, allowed: true, failures: [], canOverride: false });
    const edit = { checkClosure, editableFields: ['title', 'status_id'] as const, baselines: { title: 'Printer', status_id: 's1' }, save, newOperationId: () => `op-${++n}` };
    return { save, edit, source: createCoManagedSharedTicketDataSource(summary, '/back', { edit: edit as never }) };
  };

  it('is writable only for the allowlisted fields and still has no optional sections', () => {
    const { source } = build([]);
    expect(source.screen.readOnly).toBe(false);
    expect(source.screen.frozenFields).toContain('board_id');
    expect(source.screen.frozenFields).toContain('assigned_to');
    expect(source.screen.frozenFields).not.toContain('title');
    expect(Object.values(source.capabilities).every(v => v === false)).toBe(true);
    expect(() => (source.comments.createComment as any)()).toThrow(/read-only/);
  });

  it('calls the closure action only for the bound ticket and fails closed without an admitted edit', async () => {
    const { source, edit } = build([]);
    await expect(source.closeRules.checkTicketClosure('tk1', 's2')).resolves.toMatchObject({ allowed: true });
    expect(edit.checkClosure).toHaveBeenCalledWith('s2', undefined);
    await source.closeRules.checkTicketClosure('tk1', 's2', { category_id: 'c1' });
    expect(edit.checkClosure).toHaveBeenLastCalledWith('s2', { category_id: 'c1' });
    await expect(source.closeRules.checkTicketClosure('other', 's2')).resolves.toMatchObject({ allowed: false, canOverride: false });
    expect(edit.checkClosure).toHaveBeenCalledTimes(2);
    const readOnly = createCoManagedSharedTicketDataSource(summary, '/back');
    await expect(readOnly.closeRules.checkTicketClosure('tk1', 's2')).resolves.toMatchObject({ allowed: false, canOverride: false });
    await expect(readOnly.closeRules.getTicketAutoCloseState('tk1')).resolves.toBeNull();
  });

  it('sends the field baseline with the patch and advances it on success', async () => {
    const { source, save, edit } = build([{ ok: true }]);
    expect(await (source.ticket.updateTicket as any)('tk1', { title: 'Scanner' })).toBe('success');
    expect(save).toHaveBeenCalledWith({ operationId: 'op-1', expected: { title: 'Printer' }, patch: { title: 'Scanner' } });
    expect(edit.baselines.title).toBe('Scanner');
  });

  it('refuses fields the shared model cannot write and other tickets', async () => {
    const { source, save } = build([]);
    await expect((source.ticket.updateTicket as any)('tk1', { assigned_to: 'u1' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect((source.ticket.updateTicket as any)('tk1', { priority_id: 'p1' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect((source.ticket.updateTicket as any)('other', { title: 'x' })).rejects.toThrow(/read-only/);
    expect(save).not.toHaveBeenCalled();
  });

  it('surfaces a stale baseline as a conflict and does not advance the baseline', async () => {
    const { source, edit } = build([{ ok: false, code: 'conflict' }]);
    await expect((source.ticket.updateTicket as any)('tk1', { title: 'Scanner' })).rejects.toMatchObject({ code: 'conflict' });
    expect(edit.baselines.title).toBe('Printer');
  });

  // The composer only renders on the writable-conversation variant, and that is
  // where the "status after posting" picker was offered and silently dropped: the
  // shared command posts the message to the owning tenant and carries nothing
  // else. The two facts below belong together — the writer cannot carry a status,
  // so the capability the picker is gated on has to stay off.
  it('drops a status rider on the shared comment write, so it never claims the capability', async () => {
    const write = vi.fn(async () => ({ comment_id: 'c1' } as never));
    const conversation = { load: async () => undefined, comments: () => [],
      writeAudiences: () => ['requester'] as never, write };
    const source = createCoManagedSharedTicketDataSource(summary, '/back', { conversation: conversation as never });

    await (source.comments.addTicketCommentWithCacheForCurrentUser as any)(
      'tk1', 'Replying from the shared screen', false, false, false,
      undefined, undefined, undefined, 'requester', { statusId: 's2' },
    );

    expect(write).toHaveBeenCalledWith({ content: 'Replying from the shared screen', audience: 'requester' });
    expect(source.capabilities.commentStatusChange).toBe(false);
  });

  it('retries an unknown outcome with the exact request id and baseline, then starts fresh', async () => {
    const { source, save } = build([{ ok: false, code: 'unknownOutcome' }, { ok: true }, { ok: true }]);
    await expect((source.ticket.updateTicket as any)('tk1', { title: 'Scanner' })).rejects.toMatchObject({ code: 'unknownOutcome' });
    expect(await (source.ticket.updateTicket as any)('tk1', { title: 'Scanner' })).toBe('success');
    expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0]);
    expect(save.mock.calls[0][0].operationId).toBe('op-1');
    // A later, different edit never reuses the settled operation id.
    await (source.ticket.updateTicket as any)('tk1', { status_id: 's2' });
    expect(save.mock.calls[2][0].operationId).toBe('op-2');
  });
});

describe('co-managed shared ticket data source sharing refusals', () => {
  const message = 'Sharing settings refused this.';
  const build = (code: string, closure: unknown = null) => createCoManagedSharedTicketDataSource(summary, '/back', { edit: {
    editableFields: ['title', 'status_id'], baselines: { title: 'Printer', status_id: 's1' }, newOperationId: () => 'op',
    checkClosure: async () => closure as never, save: async () => ({ ok: false, code }), sharingRefusalMessage: () => message,
  } });

  it('returns a sharing refusal as a user-safe action error from every update method', async () => {
    const source = build('sharingRestricted');
    for (const method of ['updateTicket', 'updateTicketWithCache', 'updateTicketWithCacheForCurrentUser'] as const) {
      await expect((source.ticket[method] as any)('tk1', { title: 'Scanner' })).resolves.toEqual({ actionError: message });
    }
  });

  it('explains a refused closure pre-check with the same text', async () => {
    await expect(build('sharingRestricted', 'sharingRestricted').closeRules.checkTicketClosure('tk1', 's2'))
      .resolves.toMatchObject({ wouldClose: true, allowed: false, canOverride: false, failures: [{ message }] });
  });

  it('keeps other refusals generic', async () => {
    const source = build('forbidden');
    await expect((source.ticket.updateTicket as any)('tk1', { title: 'Scanner' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(source.closeRules.checkTicketClosure('tk1', 's2'))
      .resolves.toMatchObject({ failures: [{ message: 'The shared ticket status cannot be changed.' }] });
  });
});

describe('co-managed shared ticket sharing signal', () => {
  const assemble = (editor: Record<string, unknown>) => buildSharedTicketData({
    resource: summary.resource,
    screen: { summary } as never, details: { fields: {} } as never,
    editor: { values: {}, editableFields: [], selectedOptions: {}, ...editor } as never,
    statusOptions: { options: [], nextAfterId: null }, priorityOptions: { options: [], nextAfterId: null },
  }).editor;

  it('passes the policy signal to the browser only when the editor reports it', () => {
    expect(assemble({ sharingRestricted: true })).toEqual({ editableFields: [], baselines: {}, sharingRestricted: true });
    expect(assemble({})).toEqual({ editableFields: [], baselines: {} });
  });
});
