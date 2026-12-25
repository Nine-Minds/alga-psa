/* @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { PartialBlock } from '@blocknote/core';
import { useComposerDirtyGuard } from '@alga-psa/ui/editor/useComposerDirtyGuard';
import { useTicketCommentComposer, useComposerPrefill, type PrefillEditor } from './useTicketCommentComposer';
import { useDefaultNotificationSuppression } from '../../../lib/notificationSuppressionDefaults';
import type { ComposerAudience } from '../CommentAudienceControl';

const text = (value: string): PartialBlock[] => [{ type: 'paragraph', content: [{ type: 'text', text: value, styles: {} }] } as PartialBlock];

function setup(opts: {
  configuredAudiences?: any; audienceSelectable?: boolean; readOnly?: boolean; withEditor?: boolean; portalSubmit?: boolean;
} = {}) {
  const onContentChange = vi.fn();
  const editor: PrefillEditor = { document: [{ id: 'a' }, { id: 'b' }], replaceBlocks: vi.fn() };
  const hook = renderHook(({ readOnly }) => {
    const composer = useTicketCommentComposer({
      configuredAudiences: opts.configuredAudiences ?? null,
      audienceSelectable: opts.audienceSelectable ?? false,
      allowEmailRecipients: false,
      defaultNotificationSuppression: useDefaultNotificationSuppression(),
      portalSubmit: opts.portalSubmit,
    });
    const guard = useComposerDirtyGuard(composer.isOpen, 'test-compose');
    const editorRef = { current: opts.withEditor ? editor : null };
    const { handle } = useComposerPrefill({
      composer, readOnly, hasContent: guard.hasContent, editorRef,
      onContentChange: (content) => { onContentChange(content); guard.trackContent(content); },
    });
    return { composer, guard, handle };
  }, { initialProps: { readOnly: opts.readOnly ?? false } });
  return { ...hook, onContentChange, editor };
}

describe('composer prefill handle', () => {
  it('opens a closed composer and reports the content to the host', () => {
    const { result, onContentChange } = setup();
    let res: any;
    act(() => { res = result.current.handle.prefill({ content: text('draft') }); });
    expect(res).toEqual({ ok: true });
    expect(result.current.composer.isOpen).toBe(true);
    expect(onContentChange).toHaveBeenCalledWith(text('draft'));
    expect(result.current.composer.prefilledInitialContent).toEqual(text('draft'));
  });

  it('replaces the mounted editor and retains the same draft for remount', () => {
    const { result, editor } = setup({ withEditor: true });
    act(() => { result.current.handle.prefill({ content: text('x') }); });
    expect(editor.replaceBlocks).toHaveBeenCalledWith(['a', 'b'], text('x'));
    expect(result.current.composer.prefilledInitialContent).toEqual(text('x'));
  });

  it('refuses a dirty composer unless replace is set', () => {
    const { result } = setup();
    act(() => { result.current.handle.prefill({ content: text('typed') }); });
    let res: any;
    act(() => { res = result.current.handle.prefill({ content: text('other') }); });
    expect(res).toEqual({ ok: false, reason: 'dirty' });
    expect(result.current.composer.prefilledInitialContent).toEqual(text('typed'));
    act(() => { res = result.current.handle.prefill({ content: text('other') }, { replace: true }); });
    expect(res).toEqual({ ok: true });
    expect(result.current.composer.prefilledInitialContent).toEqual(text('other'));
  });

  it('refuses on a read-only screen', () => {
    const { result } = setup({ readOnly: true });
    let res: any;
    act(() => { res = result.current.handle.prefill({ content: text('x') }); });
    expect(res).toEqual({ ok: false, reason: 'read-only' });
    expect(result.current.composer.isOpen).toBe(false);
  });

  it('checks read-only before inspecting untracked content in the mounted editor', () => {
    const { result, rerender, editor, onContentChange } = setup({ withEditor: true, readOnly: true });
    editor.document = [{ id: 'parent', type: 'paragraph', content: [], children: text('untracked draft') }];
    const destination = { content: text('replacement'), resolution: true };
    expect(result.current.guard.hasContent).toBe(false);
    expect(result.current.handle.prefill(destination)).toEqual({ ok: false, reason: 'read-only' });
    rerender({ readOnly: false });
    expect(result.current.handle.prefill(destination)).toEqual({ ok: false, reason: 'dirty' });
    expect(editor.replaceBlocks).not.toHaveBeenCalled();
    expect(onContentChange).not.toHaveBeenCalled();
    expect(result.current.composer.isResolution).toBe(false);
  });

  it('preserves the existing draft and audience if the screen becomes read-only', () => {
    const { result, rerender, onContentChange } = setup({
      configuredAudiences: ['requester', 'shared_it'], audienceSelectable: true,
    });
    act(() => {
      result.current.handle.prefill({ content: text('existing'), audience: 'requester' });
    });
    rerender({ readOnly: true });
    expect(result.current.handle.prefill(
      { content: text('replacement'), audience: 'shared_it', resolution: true },
      { replace: true },
    )).toEqual({ ok: false, reason: 'read-only' });
    expect(onContentChange).toHaveBeenCalledExactlyOnceWith(text('existing'));
    expect(result.current.composer.prefilledInitialContent).toEqual(text('existing'));
    expect(result.current.composer.chosenAudience).toBe('requester');
    expect(result.current.composer.isResolution).toBe(false);
  });

  it('drops an audience that is not offered', () => {
    const { result } = setup({ configuredAudiences: ['organization_private', 'requester'], audienceSelectable: true });
    act(() => { result.current.handle.prefill({ content: text('x'), audience: 'shared_it' }); });
    expect(result.current.composer.chosenAudience).toBeNull();
  });

  it('keeps the resolution and drops shared_it when both are requested', () => {
    const { result } = setup({ configuredAudiences: ['organization_private', 'requester', 'shared_it'], audienceSelectable: true });
    act(() => { result.current.handle.prefill({ content: text('x'), resolution: true, audience: 'shared_it' }); });
    expect(result.current.composer.isResolution).toBe(true);
    expect(result.current.composer.chosenAudience).toBeNull();
  });

  it('validates against the effective resolution state and clears stale internal visibility', () => {
    const { result } = setup({
      configuredAudiences: ['requester', 'organization_private', 'shared_it'], audienceSelectable: true,
    });
    act(() => {
      result.current.composer.open('top');
      result.current.composer.handleAudienceChange('organization_private');
      result.current.composer.setIsResolution(true);
    });
    act(() => { result.current.handle.prefill({ content: text('draft'), audience: 'shared_it' }); });
    expect(result.current.composer.isResolution).toBe(true);
    expect(result.current.composer.chosenAudience).toBeNull();
    expect(result.current.composer.isInternal).toBe(false);
    expect(result.current.composer.audienceMissing).toBe(true);

    act(() => {
      result.current.handle.prefill({ content: text('draft'), audience: 'shared_it', resolution: false }, { replace: true });
    });
    expect(result.current.composer.isResolution).toBe(false);
    expect(result.current.composer.chosenAudience).toBe('shared_it');
    expect(result.current.composer.isInternal).toBe(true);
  });

  it('an audience sets the matching visibility', () => {
    const { result } = setup({ configuredAudiences: ['organization_private', 'requester'], audienceSelectable: true });
    act(() => { result.current.handle.prefill({ content: text('x'), audience: 'organization_private' }); });
    expect(result.current.composer.chosenAudience).toBe('organization_private');
    expect(result.current.composer.isInternal).toBe(true);
  });

  it('applies a bare internal visibility without an audience select and refuses it on the portal', () => {
    const msp = setup();
    act(() => { msp.result.current.handle.prefill({ content: text('x'), visibility: 'internal' }); });
    expect(msp.result.current.composer.isInternal).toBe(true);
    const portal = setup({ portalSubmit: true });
    expect(portal.result.current.handle.prefill({ content: text('x'), visibility: 'internal' }))
      .toEqual({ ok: false, reason: 'unavailable-audience' });
    expect(portal.result.current.composer.isOpen).toBe(false);
    expect(portal.result.current.composer.isInternal).toBe(false);
  });

  it('validates portal destinations before editor mutation and keeps requester posting public', () => {
    const { result, editor, onContentChange } = setup({
      portalSubmit: true, configuredAudiences: ['requester', 'organization_private', 'shared_it'],
      audienceSelectable: true, withEditor: true,
    });
    const privateDraft = { content: text('Private portal replacement'), audience: 'organization_private', resolution: true } as const;
    expect(result.current.handle.prefill(privateDraft)).toEqual({ ok: false, reason: 'unavailable-audience' });
    expect(editor.replaceBlocks).not.toHaveBeenCalled();
    expect(onContentChange).not.toHaveBeenCalled();
    expect(result.current.composer.isOpen).toBe(false);
    expect(result.current.composer.isResolution).toBe(false);
    expect(result.current.handle.prefill({
      content: text('Conflicting portal draft'), audience: 'requester', visibility: 'internal',
    })).toEqual({ ok: false, reason: 'unavailable-audience' });
    expect(editor.replaceBlocks).not.toHaveBeenCalled();
    act(() => {
      expect(result.current.handle.prefill({
        content: text('Public portal draft'), audience: 'requester',
      })).toEqual({ ok: true });
    });
    expect(onContentChange).toHaveBeenCalledExactlyOnceWith(text('Public portal draft'));
    expect(result.current.composer.buildSubmitArgs(false, false, undefined)).toEqual([false, false]);
  });

  it('refuses an unavailable resolution destination when the picker has no valid choices', () => {
    const { result, editor, onContentChange } = setup({
      configuredAudiences: ['shared_it'], audienceSelectable: true, withEditor: true,
    });
    expect(result.current.handle.prefill({
      content: text('Resolution draft'), audience: 'shared_it', resolution: true,
    })).toEqual({ ok: false, reason: 'unavailable-audience' });
    expect(editor.replaceBlocks).not.toHaveBeenCalled();
    expect(onContentChange).not.toHaveBeenCalled();
    expect(result.current.composer.isResolution).toBe(false);
    expect(result.current.composer.isOpen).toBe(false);
  });

  it('blocks submission if the selected destination disappears and recovers when it returns', () => {
    const editorRef: { current: PrefillEditor } = { current: { document: [], replaceBlocks: vi.fn(), isEditable: true } };
    const { result, rerender } = renderHook(({ audiences }: { audiences: ComposerAudience[] | null }) => {
      const composer = useTicketCommentComposer({
        configuredAudiences: audiences, audienceSelectable: audiences != null, allowEmailRecipients: false,
        defaultNotificationSuppression: useDefaultNotificationSuppression(),
      });
      return useComposerPrefill({ composer, readOnly: false, hasContent: false, editorRef, onContentChange: vi.fn() });
    }, { initialProps: { audiences: ['organization_private', 'requester'] } });
    act(() => {
      expect(result.current.handle.prefill({
        content: text('Private draft'), audience: 'organization_private',
      })).toEqual({ ok: true });
    });
    editorRef.current.document = [{ id: 'p', ...text('Private draft')[0] }];
    expect(result.current.canSubmit()).toBe(true);
    rerender({ audiences: ['requester'] });
    expect(result.current.canSubmit()).toBe(false);
    rerender({ audiences: null });
    expect(result.current.canSubmit()).toBe(false);
    rerender({ audiences: ['organization_private', 'requester'] });
    expect(result.current.canSubmit()).toBe(true);
  });

  it('marks the draft dirty so the dismiss and unsaved-changes guards engage, and arms the host', () => {
    const { result, onContentChange } = setup();
    expect(result.current.guard.hasContent).toBe(false);
    act(() => { result.current.handle.prefill({ content: text('x') }); });
    expect(result.current.guard.hasContent).toBe(true);
    expect(result.current.handle.hasContent()).toBe(true);
    expect(onContentChange).toHaveBeenCalledTimes(1);
  });

  it('submits the same tuple as the same state set by hand', () => {
    const cfg = { configuredAudiences: ['organization_private', 'requester'], audienceSelectable: true };
    const viaPrefill = setup(cfg);
    act(() => { viaPrefill.result.current.handle.prefill({ content: text('x'), audience: 'requester', resolution: true }); });
    const byHand = setup(cfg);
    act(() => {
      byHand.result.current.composer.open('top');
      byHand.result.current.composer.setIsResolution(true);
      byHand.result.current.composer.handleAudienceChange('requester');
    });
    expect(viaPrefill.result.current.composer.buildSubmitArgs(
      viaPrefill.result.current.composer.isInternal, viaPrefill.result.current.composer.isResolution, undefined,
    )).toEqual(byHand.result.current.composer.buildSubmitArgs(
      byHand.result.current.composer.isInternal, byHand.result.current.composer.isResolution, undefined,
    ));
  });
});

it('keeps an open ordinary draft on its original visibility when the host preference arrives', () => {
  const { result, rerender } = renderHook(({ initialInternal }) => useTicketCommentComposer({
    configuredAudiences: null,
    audienceSelectable: false,
    allowEmailRecipients: false,
    defaultNotificationSuppression: useDefaultNotificationSuppression(),
    initialInternal,
  }), { initialProps: { initialInternal: false } });

  act(() => { result.current.open('top'); });
  rerender({ initialInternal: true });
  expect(result.current.isInternal).toBe(false);
});

it('blocks a retained ordinary draft until the replacement editor displays content', () => {
  const editorRef: { current: PrefillEditor | null } = { current: null };
  const { result } = renderHook(() => {
    const composer = useTicketCommentComposer({
      configuredAudiences: null,
      audienceSelectable: false,
      allowEmailRecipients: false,
      defaultNotificationSuppression: useDefaultNotificationSuppression(),
    });
    return {
      draft: composer.draft,
      canSubmit: useComposerPrefill({ composer, editorRef, readOnly: false, hasContent: true }).canSubmit,
    };
  });

  act(() => {
    const { draft } = result.current;
    const retained = text('Restored draft');
    draft.trackEditorChange(retained, retained, draft.read().generation);
    draft.update({ restoreOnMount: true });
  });
  expect(result.current.canSubmit()).toBe(false);
  editorRef.current = { isEditable: true, document: [], replaceBlocks: vi.fn() };
  expect(result.current.canSubmit()).toBe(false);
  editorRef.current = { ...editorRef.current, document: [{ id: 'p', ...text('Restored draft')[0] }] };
  expect(result.current.canSubmit()).toBe(true);
});
