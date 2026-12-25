import { act, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  composerHandleRef, getEditor, installRangeGeometry, observeGridWidth, paragraph, pasteText, setup,
} from '../../../../../packages/tickets/src/components/ticket/__tests__/ticketDetailsComposerFixture';
import SharedCommentAttachmentPicker from '../../../components/co-managed/SharedCommentAttachmentPicker';
import { createAttachmentStaging, type AttachmentStaging } from '../../../lib/co-managed/attachmentStaging';

const renderPicker = (staging: AttachmentStaging) => (readOnly: boolean) =>
  <SharedCommentAttachmentPicker staging={staging} limits={{ maxBytes: 1048576, maxFiles: 5 }}
    attachable disabled={readOnly} />;

describe('Grid composer resize with the co-managed file picker', () => {
  beforeEach(installRangeGeometry);

  it.each([
    { draft: 'blank', text: '' },
    { draft: 'typed', text: 'Typed before resizing' },
  ])('collapses an ordinary $draft composer while retaining the staged file', async ({ text }) => {
    const resize = observeGridWidth();
    const staging = createAttachmentStaging(() => 'resize-file');
    const composer = setup('grid', undefined, true, {
      staging, renderSibling: renderPicker(staging), withHandle: false,
    });

    await resize(550, 'narrow');
    await composer.open();
    fireEvent.change(composer.control('composer-audience'), { target: { value: 'requester' } });
    if (text) pasteText(composer.editor(), text);
    const file = new File(['attachment'], 'note.txt', { type: 'text/plain' });
    fireEvent.change(document.getElementById('co-shared-comment-files')!, { target: { files: [file] } });
    expect(composer.dismissIsGuarded()).toBe(Boolean(text));
    expect(composer.navigationIsGuarded()).toBe(Boolean(text));

    await resize(900, 'medium');
    expect.soft(composer.editor()).toBeNull();
    expect.soft(composer.dismissIsGuarded()).toBe(false);
    expect.soft(composer.navigationIsGuarded()).toBe(false);
    await act(async () => {
      fireEvent.keyDown(composer.editor() ?? document.body, { key: 'Enter', code: 'Enter', ctrlKey: true });
    });
    expect.soft(composer.writeComment).not.toHaveBeenCalled();
    expect(staging.getSnapshot().map((entry) => entry.file)).toEqual([file]);

    await composer.open();
    expect(composer.editor().textContent).toBe('');
    expect(staging.getSnapshot().map((entry) => entry.file)).toEqual([file]);
  });

  it.each(['requester', 'organization_private'] as const)(
    'checks the original %s file destination against a Requester prefill after resize',
    async (audience) => {
      const resize = observeGridWidth();
      const staging = createAttachmentStaging(() => 'resize-prefill-file');
      const composer = setup('grid', undefined, true, { staging, renderSibling: renderPicker(staging) });

      await resize(550, 'narrow');
      await composer.open();
      fireEvent.change(composer.control('composer-audience'), { target: { value: audience } });
      const file = new File(['attachment'], 'note.txt', { type: 'text/plain' });
      fireEvent.change(document.getElementById('co-shared-comment-files')!, { target: { files: [file] } });
      await resize(900, 'medium');

      const handle = composerHandleRef.current!;
      expect(handle.isOpen()).toBe(false);
      expect(handle.hasContent()).toBe(true);
      const prefill = { content: paragraph('Requester prefill'), audience: 'requester' } as const;
      act(() => { expect(handle.prefill(prefill)).toEqual({ ok: false, reason: 'dirty' }); });
      expect(staging.getSnapshot().map((entry) => entry.file)).toEqual([file]);
      act(() => { expect(handle.prefill(prefill, { replace: true })).toEqual({ ok: true }); });
      expect(staging.getSnapshot().map((entry) => entry.file)).toEqual(audience === 'requester' ? [file] : []);
    },
  );
});

describe.each(['entry', 'grid'] as const)('TicketDetails %s with the co-managed file picker', (layout) => {
  const audienceControl = (composer: ReturnType<typeof setup>) =>
    composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
  const requester = { content: paragraph('Requester replacement'), visibility: 'client' } as const;

  it.each([false, true].flatMap((withText) => [false, true].map((changeAudience) => ({ withText, changeAudience }))))(
    'isolates a staged private file (text: $withText, select Requester first: $changeAudience)',
    async ({ withText, changeAudience }) => {
      const staging = createAttachmentStaging(() => 'staged-file');
      const composer = setup(layout, undefined, true, { staging, renderSibling: renderPicker(staging) });
      const filesAtWrite = vi.fn(() => staging.getSnapshot().map((entry) => entry.file));
      composer.writeComment.mockImplementation(async () => {
        filesAtWrite();
        return true;
      });
      await composer.open();
      fireEvent.change(audienceControl(composer), { target: { value: 'organization_private' } });
      if (withText) pasteText(composer.editor(), 'Original private note');
      const file = new File(['private'], 'private.txt', { type: 'text/plain' });
      fireEvent.change(document.getElementById('co-shared-comment-files')!, { target: { files: [file] } });
      const handle = composerHandleRef.current!;
      expect(handle.hasContent()).toBe(true);
      expect(composer.dismissIsGuarded()).toBe(withText);
      if (changeAudience) fireEvent.change(audienceControl(composer), { target: { value: 'requester' } });
      act(() => { expect(handle.prefill(requester)).toEqual({ ok: false, reason: 'dirty' }); });
      expect(staging.getSnapshot().map((entry) => entry.file)).toEqual([file]);
      expect(audienceControl(composer)).toHaveValue(changeAudience ? 'requester' : 'organization_private');
      act(() => { expect(handle.prefill(requester, { replace: true })).toEqual({ ok: true }); });
      expect.soft(staging.getSnapshot()).toEqual([]);
      expect(audienceControl(composer)).toHaveValue('requester');
      await act(async () => { fireEvent.click(composer.send()); });
      expect(composer.writeComment).toHaveBeenCalledTimes(1);
      expect(composer.writeComment.mock.calls[0][6]).toBe('requester');
      expect(filesAtWrite).toHaveReturnedWith([]);
    },
  );

  it('registers ordinary guards only while the open editor contains content', async () => {
    const staging = createAttachmentStaging(() => 'file-only');
    const composer = setup(layout, undefined, true, { staging, renderSibling: renderPicker(staging), withHandle: false });
    const checkGuards = (active: boolean) => {
      expect.soft(composer.dismissIsGuarded()).toBe(active);
      expect.soft(composer.navigationIsGuarded()).toBe(active);
    };
    fireEvent.change(document.getElementById('co-shared-comment-files')!, {
      target: { files: [new File(['file'], 'file.txt')] },
    });
    checkGuards(false);
    await composer.open();
    checkGuards(false);
    pasteText(composer.editor(), 'Ordinary draft');
    checkGuards(true);
    const editor = getEditor()!;
    act(() => { editor.updateBlock(editor.document[0].id, { content: [] }); });
    checkGuards(false);
    expect(staging.getSnapshot()).toHaveLength(1);
  });

  it('keeps a freshly selected Requester file through a same-destination replacement', async () => {
    const staging = createAttachmentStaging(() => 'selected-file');
    const composer = setup(layout, undefined, true, { staging, renderSibling: renderPicker(staging) });
    const chooseFile = (file: File) => fireEvent.change(document.getElementById('co-shared-comment-files')!, {
      target: { files: [file] },
    });
    await composer.open();
    fireEvent.change(audienceControl(composer), { target: { value: 'organization_private' } });
    chooseFile(new File(['private'], 'private.txt'));
    fireEvent.change(audienceControl(composer), { target: { value: 'requester' } });
    fireEvent.click(document.getElementById('co-shared-comment-file-remove-selected-file')!);
    const requesterFile = new File(['public'], 'public.txt');
    chooseFile(requesterFile);

    const filesAtWrite = vi.fn(() => staging.getSnapshot().map((entry) => entry.file));
    composer.writeComment.mockImplementation(async () => {
      filesAtWrite();
      return true;
    });
    act(() => {
      expect(composerHandleRef.current!.prefill(requester, { replace: true })).toEqual({ ok: true });
    });
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment.mock.calls[0][6]).toBe('requester');
    expect(filesAtWrite).toHaveReturnedWith([requesterFile]);
  });

  it('keeps ordinary staged files through a failed Send and clears them on cancel or success', async () => {
    const staging = createAttachmentStaging(() => 'shared-file');
    const composer = setup(layout, undefined, true, { staging, audiences: ['requester', 'shared_it'], renderSibling: renderPicker(staging) });
    const file = new File(['shared'], 'shared.txt', { type: 'text/plain' });
    const chooseFile = () => fireEvent.change(document.getElementById('co-shared-comment-files')!, {
      target: { files: [file] },
    });
    chooseFile();
    expect(composer.dismissIsGuarded()).toBe(false);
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
