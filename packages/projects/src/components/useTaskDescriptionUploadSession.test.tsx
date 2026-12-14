/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'react-hot-toast';
import { useTaskDescriptionUploadSession } from './useTaskDescriptionUploadSession';
import { ProjectDataSourceProvider } from '../context/ProjectDataSourceContext';
import { nativeProjectDataSource } from '../lib/nativeProjectDataSource';

const translate = vi.hoisted(() => vi.fn((key: string) => `translated:${key}`));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
afterEach(cleanup);
const image = () => new File(['pixels'], 'image.png', { type: 'image/png' });
const document = { document_id: 'a0000000-0000-4000-8000-000000000001', file_id: 'b0000000-0000-4000-8000-000000000001', mime_type: 'image/png' };
function setup({ taskId, editable = true, supported = true }: { taskId?: string; editable?: boolean; supported?: boolean } = {}) {
  const upload = vi.fn().mockResolvedValue({ success: true, document });
  const discard = vi.fn().mockResolvedValue({ deletedDocumentIds: [document.document_id], failures: [] });
  const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
  const onDiscard = vi.fn();
  const source = { ...nativeProjectDataSource, descriptionUploads: supported ? { upload, discard, status } : undefined };
  const hook = renderHook(() => useTaskDescriptionUploadSession('phase-1', taskId, 'user-1', editable, onDiscard), {
    wrapper: ({ children }) => <ProjectDataSourceProvider dataSource={source}>{children}</ProjectDataSourceProvider>,
  });
  return { ...hook, upload, discard, status, onDiscard };
}

describe('task description upload lifecycle', () => {
  it('uploads without a task ID, retains a stable identity and uses permanent URLs', async () => {
    const h = setup();
    let url = '';
    await act(async () => { url = await h.result.current.uploadFile(image()); });
    expect(url).toBe(`/api/documents/view/${document.file_id}`);
    const scope = h.upload.mock.calls[0][1];
    expect(scope).toEqual({ userId: 'user-1', phaseId: 'phase-1', sessionId: expect.any(String) });
    expect(h.upload.mock.calls[0][0].get('commentAttachmentDraft')).toBeNull();
    h.rerender();
    expect(h.result.current.saveArgs()).toEqual([{ phaseId: scope.phaseId, sessionId: scope.sessionId }]);
  });

  it.each([{ editable: false }, { supported: false }])('does not expose uploads on restricted editors: %o', opts => {
    const h = setup(opts);
    expect(h.result.current.uploadFile).toBeUndefined();
    expect(h.result.current.saveArgs()).toEqual([]);
  });

  it('keeps completed uploads after failed save and checks committed associations before retry', async () => {
    const h = setup({ taskId: 'task-1' });
    await act(async () => { await h.result.current.uploadFile(image()); });
    expect(await h.result.current.committedTaskId()).toBeNull();
    expect(h.result.current.draftClipboardImages).toHaveLength(1);
    h.status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
    expect(await h.result.current.committedTaskId()).toBe('task-1');
    await act(async () => { await h.result.current.reconcileSaved(); });
    expect(h.result.current.draftClipboardImages).toEqual([]);
    expect(h.upload).toHaveBeenCalledOnce();
  });

  it('retains failed cleanup for retry without discarding the editor', async () => {
    const h = setup();
    await act(async () => { await h.result.current.uploadFile(image()); });
    h.discard.mockResolvedValueOnce({ deletedDocumentIds: [], failures: [{ documentId: document.document_id, reason: 'storage unavailable' }] });
    await act(async () => { await h.result.current.requestDiscard(); });
    expect(h.onDiscard).not.toHaveBeenCalled();
    expect(h.result.current.draftClipboardImages).toHaveLength(1);
    await act(async () => { await h.result.current.requestDiscard(); });
    expect(h.onDiscard).toHaveBeenCalledOnce();
  });

  it('uses translated cleanup success and failure messages', async () => {
    const h = setup();
    await act(async () => { await h.result.current.uploadFile(image()); });
    h.discard.mockResolvedValueOnce({ deletedDocumentIds: [], failures: [{ documentId: document.document_id, reason: 'denied' }] });
    await act(async () => { await h.result.current.requestDiscard(); });
    expect(toast.error).toHaveBeenCalledWith('translated:messages.pastedImagesDeleteFailed');
    await act(async () => { await h.result.current.requestDiscard(); });
    expect(toast.success).toHaveBeenCalledWith('translated:messages.pastedImagesDeleted');
  });

  it('translates thrown cleanup failures and retains the upload for retry', async () => {
    const h = setup();
    await act(async () => { await h.result.current.uploadFile(image()); });
    h.discard.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { await h.result.current.requestDiscard(); });
    expect(toast.error).toHaveBeenLastCalledWith('translated:messages.pastedImagesDeleteFailed');
    expect(h.onDiscard).not.toHaveBeenCalled();
    expect(h.result.current.draftClipboardImages).toHaveLength(1);
    await act(async () => { await h.result.current.requestDiscard(); });
    expect(h.onDiscard).toHaveBeenCalledOnce();
  });

  it('drains uploads that finish during cancellation before closing', async () => {
    const h = setup();
    let finish!: (value: unknown) => void;
    h.upload.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    let pending!: Promise<unknown>;
    await act(async () => { pending = h.result.current.uploadFile(image()).catch(error => error); });
    expect(h.result.current.hasPendingWork()).toBe(true);
    let cancel!: Promise<void>;
    act(() => { cancel = Promise.resolve(h.result.current.requestDiscard()); });
    expect(h.onDiscard).not.toHaveBeenCalled();
    await act(async () => { finish({ success: true, document }); await pending; await cancel; });
    expect(h.discard).toHaveBeenCalledOnce();
    expect(h.onDiscard).toHaveBeenCalledOnce();
  });

  it('allows cancel after an upload is explicitly denied without claiming a draft', async () => {
    const h = setup();
    h.upload.mockResolvedValue({ permissionError: 'Permission denied' });
    await act(async () => { await expect(h.result.current.uploadFile(image())).rejects.toThrow('Permission denied'); });
    expect(h.result.current.saveArgs()).toEqual([]);
    await act(async () => { await h.result.current.requestDiscard(); });
    expect(h.discard).not.toHaveBeenCalled();
    expect(h.onDiscard).toHaveBeenCalledOnce();
  });

  it('cleans server-owned uploads even if the upload response was lost', async () => {
    const h = setup();
    h.upload.mockRejectedValue(new Error('connection lost'));
    await act(async () => { await expect(h.result.current.uploadFile(image())).rejects.toThrow('connection lost'); });
    await act(async () => { await h.result.current.requestDiscard(); });
    expect(h.discard).toHaveBeenCalledOnce();
  });

  it('blocks closing after saved-image reconciliation fails and retries it', async () => {
    const h = setup();
    await act(async () => { await h.result.current.uploadFile(image()); });
    h.status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
    h.discard.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { await expect(h.result.current.reconcileSaved()).rejects.toThrow('offline'); });
    expect(h.result.current.draftClipboardImages).toHaveLength(1);
    await act(async () => { await h.result.current.reconcileSaved(); });
    expect(h.result.current.draftClipboardImages).toEqual([]);
  });
});


describe('pasting after a committed save needs recovery', () => {
  it('still retries earlier cleanup when the next paste is denied', async () => {
    const h = setup();
    await act(async () => { await h.result.current.uploadFile(image()); });
    h.status.mockResolvedValue({ state: 'saved', taskId: 'saved-task' });
    h.discard.mockResolvedValue({ deletedDocumentIds: [], failures: [{ documentId: 'unused', reason: 'offline' }] });
    await act(async () => { await expect(h.result.current.reconcileSaved()).rejects.toThrow('unused images'); });
    h.upload.mockResolvedValueOnce({ permissionError: 'Denied' });
    await act(async () => { await expect(h.result.current.uploadFile(image())).rejects.toThrow('Denied'); });
    await act(async () => { await expect(h.result.current.reconcileSaved()).rejects.toThrow('unused images'); });
    expect(h.discard).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('uses the committed task after a text-only create (earlier upload failed=%s)', async failed => {
    const h = setup();
    if (failed) {
      h.upload.mockResolvedValueOnce({ success: false, error: 'Upload rejected' });
      await act(async () => { await expect(h.result.current.uploadFile(image())).rejects.toThrow('Upload rejected'); });
    }
    h.result.current.recordSavedTask('saved-task');
    await act(async () => { await h.result.current.uploadFile(image()); });
    expect(h.upload.mock.calls.at(-1)![1]).toMatchObject({ taskId: 'saved-task' });
    if (failed) expect(h.upload.mock.calls[1][1].sessionId).not.toBe(h.upload.mock.calls[0][1].sessionId);
    expect(await h.result.current.committedTaskId()).toBe('saved-task');
  });

  it.each(['linking', 'reconciliation', 'lost response'])('opens a new session after %s failure and retains old cleanup', async failure => {
    const h = setup();
    await act(async () => { await h.result.current.uploadFile(image()); });
    const oldScope = h.result.current.saveArgs()[0]!;
    h.status.mockImplementation(async scope => scope.sessionId === oldScope.sessionId
      ? { state: 'saved', taskId: 'saved-task' } : { state: 'open', taskId: null });
    if (failure === 'reconciliation') {
      h.discard.mockResolvedValueOnce({ deletedDocumentIds: [], failures: [{ documentId: 'unused', reason: 'storage offline' }] });
      await act(async () => { await expect(h.result.current.reconcileSaved()).rejects.toThrow('unused images'); });
    }
    // Simultaneous pastes must rotate only once, even with the old BlockNote callback.
    const paste = h.result.current.uploadFile;
    await act(async () => { await Promise.all([paste(image()), paste(image())]); });
    const newScope = h.result.current.saveArgs()[0]!;
    expect(newScope).toEqual({ ...oldScope, sessionId: expect.any(String), taskId: 'saved-task' });
    expect(newScope.sessionId).not.toBe(oldScope.sessionId);
    expect(h.upload.mock.calls.slice(1).map(call => call[1].sessionId)).toEqual([newScope.sessionId, newScope.sessionId]);
    expect(await h.result.current.committedTaskId()).toBe('saved-task');
    h.discard.mockClear();
    await act(async () => { await h.result.current.requestDiscard(); });
    expect(h.discard.mock.calls.map(call => call[0])).toEqual([oldScope, newScope]);
    expect(h.onDiscard).toHaveBeenCalledOnce();
  });
});


describe('task deletion upload coordination', () => {
  it('drains a late upload, cleans while the parent exists, and skips unmount cleanup after deletion', async () => {
    const h = setup({ taskId: 'task-1' });
    let finish!: (value: unknown) => void;
    h.upload.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    let pending!: Promise<unknown>;
    await act(async () => { pending = h.result.current.uploadFile(image()).catch(error => error); });
    let deletion!: Promise<boolean>;
    act(() => { deletion = h.result.current.prepareForTaskDeletion(); });
    expect(h.discard).not.toHaveBeenCalled();
    await act(async () => { finish({ success: true, document }); await pending; expect(await deletion).toBe(true); });
    expect(h.discard).toHaveBeenCalledOnce();
    expect(h.onDiscard).not.toHaveBeenCalled();
    await act(async () => { await expect(h.result.current.uploadFile(image())).rejects.toThrow('deletion'); });
    h.unmount();
    await act(async () => {});
    expect(h.discard).toHaveBeenCalledOnce();
  });

  it('retains cleanup failures for deletion retry without closing or reuploading', async () => {
    const h = setup({ taskId: 'task-1' });
    await act(async () => { await h.result.current.uploadFile(image()); });
    h.discard.mockResolvedValueOnce({ deletedDocumentIds: [], failures: [{ documentId: document.document_id, reason: 'offline' }] });
    await act(async () => { expect(await h.result.current.prepareForTaskDeletion()).toBe(false); });
    expect(h.onDiscard).not.toHaveBeenCalled();
    expect(h.result.current.draftClipboardImages).toHaveLength(1);
    await act(async () => { expect(await h.result.current.prepareForTaskDeletion()).toBe(true); });
    expect(h.discard).toHaveBeenCalledTimes(2);
    expect(h.upload).toHaveBeenCalledOnce();
  });
});
