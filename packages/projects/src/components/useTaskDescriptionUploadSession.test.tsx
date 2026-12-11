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
    act(() => { pending = h.result.current.uploadFile(image()).catch(error => error); });
    expect(h.result.current.hasPendingWork()).toBe(true);
    let cancel!: Promise<void>;
    act(() => { cancel = Promise.resolve(h.result.current.requestDiscard()); });
    expect(h.onDiscard).not.toHaveBeenCalled();
    await act(async () => { finish({ success: true, document }); await pending; await cancel; });
    expect(h.discard).toHaveBeenCalledOnce();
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
