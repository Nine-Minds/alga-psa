import { act, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { composerHandleRef, paragraph, setup } from '../../../../../packages/tickets/src/components/ticket/__tests__/ticketDetailsComposerFixture';
import SharedCommentAttachmentPicker from '../../../components/co-managed/SharedCommentAttachmentPicker';
import { createAttachmentStaging, type AttachmentStaging } from '../../../lib/co-managed/attachmentStaging';

const renderPicker = (staging: AttachmentStaging) => (readOnly: boolean) =>
  <SharedCommentAttachmentPicker staging={staging} limits={{ maxBytes: 1048576, maxFiles: 5 }}
    attachable disabled={readOnly} />;

function pasteText(editor: HTMLElement, content: string) {
  vi.stubGlobal('ClipboardEvent', Event);
  fireEvent.paste(editor, {
    clipboardData: { types: ['text/plain'], getData: (type: string) => type === 'text/plain' ? content : '' },
  });
}

describe.each(['entry', 'grid'] as const)('TicketDetails %s with the co-managed file picker', (layout) => {
  const audienceControl = (composer: ReturnType<typeof setup>) =>
    composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
  const requester = { content: paragraph('Requester replacement'), visibility: 'client' } as const;

  it.each([false, true])('isolates a separately staged private file (text: %s)', async (withText) => {
    const staging = createAttachmentStaging(() => 'staged-file');
    const composer = setup(layout, undefined, true, { staging, renderSibling: renderPicker(staging) });
    composer.writeComment.mockImplementation(async () => {
      expect(staging.getSnapshot()).toEqual([]);
      return true;
    });
    await composer.open();
    fireEvent.change(audienceControl(composer), { target: { value: 'organization_private' } });
    if (withText) pasteText(composer.editor(), 'Original private note');
    const file = new File(['private'], 'private.txt', { type: 'text/plain' });
    fireEvent.change(document.getElementById('co-shared-comment-files')!, { target: { files: [file] } });
    const handle = composerHandleRef.current!;
    expect.soft(handle.hasContent()).toBe(true);
    expect.soft(composer.dismissIsGuarded()).toBe(true);
    act(() => { expect.soft(handle.prefill(requester)).toEqual({ ok: false, reason: 'dirty' }); });
    expect.soft(staging.getSnapshot().map((entry) => entry.file)).toEqual([file]);
    expect.soft(audienceControl(composer)).toHaveValue('organization_private');
    act(() => { expect.soft(handle.prefill(requester, { replace: true })).toEqual({ ok: true }); });
    expect.soft(staging.getSnapshot()).toEqual([]);
    expect.soft(audienceControl(composer)).toHaveValue('requester');
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenCalledTimes(1);
  });

  it('keeps ordinary staged files through a failed Send and clears them on cancel or success', async () => {
    const staging = createAttachmentStaging(() => 'shared-file');
    const composer = setup(layout, undefined, true, { staging, audiences: ['requester', 'shared_it'], renderSibling: renderPicker(staging) });
    const file = new File(['shared'], 'shared.txt', { type: 'text/plain' });
    const chooseFile = () => fireEvent.change(document.getElementById('co-shared-comment-files')!, {
      target: { files: [file] },
    });
    chooseFile();
    expect(composer.dismissIsGuarded()).toBe(true);
    await composer.open();
    fireEvent.change(audienceControl(composer), { target: { value: 'shared_it' } });
    pasteText(composer.editor(), 'Ordinary shared note');
    composer.writeComment.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(composer.send()); });
    expect(staging.getSnapshot().map((entry) => entry.file)).toEqual([file]);
    expect(composer.editor()).toHaveTextContent('Ordinary shared note');
    composer.writeComment.mockImplementation(async (_content, internal, _resolution, _close, _schedule, _recipients, audience) => {
      expect(internal).toBe(true);
      expect(audience).toBe('shared_it');
      expect(staging.getSnapshot().map((entry) => entry.file)).toEqual([file]);
      staging.clear();
      return true;
    });
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenCalledTimes(2);
    expect(staging.getSnapshot()).toHaveLength(0);
    await composer.open();
    chooseFile();
    await act(async () => {
      fireEvent.click(composer.control(layout === 'entry' ? 'cancel-comment-btn' : 'composer-cancel'));
    });
    expect(staging.getSnapshot()).toHaveLength(0);
    expect(composer.dismissIsGuarded()).toBe(false);
  });
});
