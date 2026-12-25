// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import type { ReactNode } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { composeTicketDataSource, type TicketDataSource } from '@alga-psa/tickets/lib/ticketDataSource';
import { TicketDataSourceProvider, useTicketDataSource } from '@alga-psa/tickets/components/ticket/TicketDataSourceContext';
import { composerHandleRef, installRangeGeometry, paragraph, pasteText, setup } from '../../../../../packages/tickets/src/components/ticket/__tests__/ticketDetailsComposerFixture';
import { CoManagedLocalTicketDataSourceProvider } from '../../../components/co-managed/CoManagedLocalTicketDataSourceProvider';

const actions = vi.hoisted(() => ({ load: vi.fn(), begin: vi.fn(), upload: vi.fn(), publish: vi.fn(), nativeWrite: vi.fn() }));
vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({ addTicketCommentWithCacheForCurrentUser: actions.nativeWrite }));
vi.mock('@alga-psa/tickets/actions/comment-actions/commentActions', () => ({ findCommentsByTicketId: async () => [] }));
const resource = { tenant: 'tenant-1', id: 'ticket-1', relationshipId: 'relationship-1', kind: 'ticket' };
vi.mock('@/lib/actions/coManagedLocalTicketActions', () => ({ getCoManagedLocalTicketResourceAction: async () => resource }));
vi.mock('@/lib/actions/coManagedTicketConversationActions', () => ({ getCoManagedTicketConversationScreenAction: actions.load }));
vi.mock('@/lib/actions/coManagedConversationDraftActions', () => ({
  beginCoManagedConversationDraftAction: actions.begin,
  uploadCoManagedDraftAttachmentAction: actions.upload,
  publishCoManagedConversationDraftAction: actions.publish,
}));
vi.mock('@/components/co-managed/CoManagedDraftRestore', () => ({ default: () => null }));
vi.mock('@/components/co-managed/CoManagedCommentAttachments', () => ({ default: () => null }));
vi.mock('@/components/co-managed/CoManagedThreadDisclosure', () => ({ default: () => null }));
vi.mock('@/components/co-managed/CoManagedTicketSection', () => ({ default: () => null }));
vi.mock('@/components/co-managed/CoManagedEffortSummary', () => ({ CoManagedEffortSummary: () => null }));

function FixtureData({ source, children }: { source: TicketDataSource; children: ReactNode }) {
  const provider = useTicketDataSource();
  return <TicketDataSourceProvider dataSource={composeTicketDataSource(source, {
    screen: provider.screen,
    conversation: provider.conversation,
    comments: {
      addTicketCommentWithCacheForCurrentUser: provider.comments.addTicketCommentWithCacheForCurrentUser,
      findCommentsByTicketId: provider.comments.findCommentsByTicketId,
    },
  })}>{children}</TicketDataSourceProvider>;
}

describe.each(['entry', 'grid'] as const)('%s through the local co-managed provider', (layout) => {
  beforeEach(() => {
    installRangeGeometry();
    vi.resetAllMocks();
    vi.stubGlobal('crypto', webcrypto);
    actions.load.mockResolvedValue({ items: [], nextBefore: null, actor: { tenant: resource.tenant, userId: 'user-1' }, writeAudiences: ['shared_it'] });
  });

  async function mount() {
    const composer = setup(layout, undefined, true, {
      wrapDataSource: (source, children, readOnly) => (
        <CoManagedLocalTicketDataSourceProvider ticketId={resource.id} readOnly={readOnly}>
          <FixtureData source={source}>{children}</FixtureData>
        </CoManagedLocalTicketDataSourceProvider>
      ),
    });
    await waitFor(() => expect(document.getElementById('co-shared-comment-files')).toBeInTheDocument());
    await composer.open();
    const audience = composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
    const stage = () => {
      const file = new File(['selected bytes'], 'selected.txt', { type: 'text/plain' });
      Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode('selected bytes').buffer });
      fireEvent.change(document.getElementById('co-shared-comment-files')!, { target: { files: [file] } });
      return file;
    };
    return { ...composer, audience, stage };
  }

  it.each(['requester', 'organization_private'] as const)('refuses %s replacements with files owned by that destination', async (destination) => {
    const nativeWrite = actions.nativeWrite;
    const composer = await mount();
    fireEvent.change(composer.audience, { target: { value: destination } });
    composer.stage();
    const request = { content: paragraph('Replacement'), audience: destination };
    act(() => {
      expect.soft(composerHandleRef.current!.prefill(request, { replace: true }).ok).toBe(false);
    });
    expect.soft(composer.editor()).not.toHaveTextContent('Replacement');
    pasteText(composer.editor(), 'Original note');
    const selectedAudience = destination === 'requester' ? 'organization_private' : 'requester';
    fireEvent.change(composer.audience, { target: { value: selectedAudience } });
    act(() => {
      expect(composerHandleRef.current!.prefill(request, { replace: true }).ok).toBe(false);
    });
    expect(composer.audience).toHaveValue(selectedAudience);
    expect(composer.editor()).toHaveTextContent('Original note');
    expect(screen.getByText('selected.txt')).toBeInTheDocument();
    expect(nativeWrite).not.toHaveBeenCalled();
    expect(actions.begin).not.toHaveBeenCalled();

    // A failed ordinary native write keeps the original file and draft, and the
    // retry still carries the original visibility on the real provider route.
    fireEvent.change(composer.audience, { target: { value: destination } });
    nativeWrite.mockRejectedValueOnce(new Error('Write failed')).mockResolvedValueOnce({ comment_id: 'native' } as never);
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.editor()).toHaveTextContent('Original note');
    expect(screen.getByText('selected.txt')).toBeInTheDocument();
    await act(async () => { fireEvent.click(composer.send()); });
    expect(nativeWrite).toHaveBeenCalledTimes(2);
    expect(nativeWrite.mock.calls[1][2]).toBe(destination === 'organization_private');
    expect(nativeWrite.mock.calls[1][8]).toBe(destination);
    expect(actions.begin).not.toHaveBeenCalled();
  });

  it.each(['requester', 'organization_private'] as const)(
    'refuses content-only replacement of a staged %s draft',
    async (destination) => {
      const composer = await mount();
      fireEvent.change(composer.audience, { target: { value: destination } });
      pasteText(composer.editor(), 'Original note');
      composer.stage();

      act(() => {
        expect(composerHandleRef.current!.prefill({ content: paragraph('Replacement') }, { replace: true }))
          .toEqual({ ok: false, reason: 'unsupported-attachments' });
      });
      expect(composer.audience).toHaveValue(destination);
      expect(composer.editor()).toHaveTextContent('Original note');
      expect(screen.getByText('selected.txt')).toBeInTheDocument();
      expect(actions.nativeWrite).not.toHaveBeenCalled();
      expect(actions.begin).not.toHaveBeenCalled();
    },
  );

  it('checks staged ownership against the displayed audience after choosing a closed status', async () => {
    const composer = await mount();
    fireEvent.change(composer.audience, { target: { value: 'shared_it' } });
    pasteText(composer.editor(), 'Original note');
    const status = composer.control(layout === 'entry' ? 'status-after-posting-select' : 'composer-status-after-posting-select');
    fireEvent.change(status, { target: { value: 'status-closed' } });
    expect(composer.audience).toHaveValue('organization_private');
    composer.stage();

    act(() => {
      expect.soft(composerHandleRef.current!.prefill({ content: paragraph('Replacement') }, { replace: true }))
        .toEqual({ ok: false, reason: 'unsupported-attachments' });
    });
    expect.soft(composer.audience).toHaveValue('organization_private');
    expect.soft(composer.editor()).toHaveTextContent('Original note');
    expect(status).toHaveValue('status-closed');
    expect(screen.queryByText('selected.txt')).toBeInTheDocument();
  });

  it.each(['prefilled', 'ordinary'] as const)('owns picker edits for a pending %s native send', async (draftType) => {
    const composer = await mount();
    fireEvent.change(composer.audience, { target: { value: 'requester' } });
    if (draftType === 'prefilled') {
      act(() => {
        expect(composerHandleRef.current!.prefill({ content: paragraph('Prefilled note') })).toEqual({ ok: true });
      });
    } else {
      pasteText(composer.editor(), 'Ordinary note');
    }

    let finish!: () => void;
    actions.nativeWrite.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ comment_id: 'native' });
    }));
    const picker = document.getElementById('co-shared-comment-files')!;
    fireEvent.click(composer.send());
    await waitFor(() => expect(finish).toBeDefined());
    if (draftType === 'prefilled') expect(picker).toBeDisabled();
    else expect(picker).toBeEnabled();

    // Also exercise a change event from a file dialog opened before Send.
    composer.stage();
    if (draftType === 'prefilled') expect(screen.queryByText('selected.txt')).toBeNull();
    await act(async () => { finish(); });
    await waitFor(() => expect(composer.editor()).toBeNull());
    expect(picker).toBeEnabled();
    if (draftType === 'prefilled') {
      expect(screen.queryByText('selected.txt')).toBeNull();
      composer.stage();
    }
    expect(screen.getByText('selected.txt')).toBeInTheDocument();
    expect(actions.nativeWrite).toHaveBeenCalledTimes(1);
    expect(actions.begin).not.toHaveBeenCalled();
  });

  it.each(['explicit', 'inherited'] as const)('sends retained Shared IT file bytes with an %s audience after a failed attempt', async (selection) => {
    const nativeWrite = actions.nativeWrite;
    const composer = await mount();
    fireEvent.change(composer.audience, { target: { value: 'shared_it' } });
    const file = composer.stage();
    if (selection === 'explicit') fireEvent.change(composer.audience, { target: { value: 'requester' } });
    act(() => {
      expect(composerHandleRef.current!.prefill({
        content: paragraph('Shared replacement'),
        ...(selection === 'explicit' ? { audience: 'shared_it' as const } : {}),
      }, { replace: true })).toEqual({ ok: true });
    });
    expect(composer.audience).toHaveValue('shared_it');
    expect(screen.getByText('selected.txt')).toBeInTheDocument();
    actions.begin.mockImplementation(async (_resource, request) => ({ ok: true, draft: {
      storeTenant: resource.tenant, operationId: request.operationId, status: 'draft', uploadedAttachmentIds: [],
    } }));
    let finishUpload!: () => void;
    actions.upload.mockResolvedValueOnce({ ok: false, code: 'unknownOutcome' }).mockImplementationOnce(() => new Promise((resolve) => {
      finishUpload = () => resolve({ ok: true });
    }));
    actions.publish.mockImplementation(async () => {
      actions.load.mockResolvedValue({ items: [{ storeTenant: resource.tenant, commentId: 'saved', threadId: 'thread',
        audience: 'shared_it', createdAt: '2026-12-24T12:00:00.000Z', note: 'Shared replacement' }], nextBefore: null,
        actor: { tenant: resource.tenant, userId: 'user-1' }, writeAudiences: ['shared_it'] });
      return { ok: true, receipt: { commentId: 'saved' } };
    });
    await act(async () => { fireEvent.click(composer.send()); });
    await screen.findByText('coManaged.conversation.drafts.unsent');
    await waitFor(() => expect(document.getElementById('co-shared-comment-files')).toBeEnabled());
    expect(composer.editor()).toHaveTextContent('Shared replacement');
    expect(actions.publish).not.toHaveBeenCalled();
    fireEvent.click(composer.send());
    await waitFor(() => expect(finishUpload).toBeDefined());
    const remove = document.querySelector('[id^="co-shared-comment-file-remove-"]')!;
    expect(remove).toBeDisabled();
    fireEvent.click(remove);
    expect(screen.getByText('selected.txt')).toBeInTheDocument();
    await act(async () => { finishUpload(); });
    await waitFor(() => expect(composer.editor()).toBeNull());
    expect(actions.begin).toHaveBeenCalledTimes(2);
    const request = actions.begin.mock.calls[1][1];
    expect(request).toMatchObject({ audience: 'shared_it', files: [{ fileName: file.name, size: file.size }] });
    expect(actions.begin.mock.calls[0][1]).toEqual(request);
    expect(actions.upload.mock.calls[1][3].get('file')).toEqual(file);
    expect(actions.publish).toHaveBeenCalledTimes(1);
    expect(nativeWrite).not.toHaveBeenCalled();
    expect(composer.editor()).toBeNull();
  });
});
