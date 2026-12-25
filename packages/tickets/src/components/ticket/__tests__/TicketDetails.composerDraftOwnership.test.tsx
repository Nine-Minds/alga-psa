import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { composerHandleRef, getEditor, installRangeGeometry, observeGridWidth, paragraph, pasteText, setup } from './ticketDetailsComposerFixture';

const oldRecipients = { cc: ['old-cc@example.com'], bcc: ['old-bcc@example.com'] };
const newRecipients = { cc: ['new-cc@example.com'], bcc: ['new-bcc@example.com'] };

describe.each(['entry', 'grid'] as const)('TicketDetails %s draft ownership', (layout) => {
  beforeEach(installRangeGeometry);
  const classic = layout === 'entry';
  const control = (composer: ReturnType<typeof setup>, classicId: string, gridId: string) =>
    composer.control(classic ? classicId : gridId);
  const cancel = (composer: ReturnType<typeof setup>) => control(composer, 'cancel-comment-btn', 'composer-cancel');
  const toggleRecipients = (composer: ReturnType<typeof setup>) =>
    fireEvent.click(control(composer, 'ticket-comment-cc-bcc-toggle', 'composer-ticket-comment-cc-bcc-toggle'));
  const addRecipients = (composer: ReturnType<typeof setup>, recipients: typeof oldRecipients, keepExpanded = false) => {
    toggleRecipients(composer);
    for (const kind of ['cc', 'bcc'] as const) {
      const input = control(composer, `ticket-comment-${kind}-input-input`, `composer-ticket-comment-${kind}-input-input`);
      fireEvent.change(input, { target: { value: recipients[kind][0] } });
      fireEvent.keyDown(input, { key: 'Enter' });
    }
    if (!keepExpanded) toggleRecipients(composer);
  };
  const selectAudience = (composer: ReturnType<typeof setup>, audience: 'requester' | 'organization_private') =>
    fireEvent.change(control(composer, 'audience-select', 'composer-audience'), { target: { value: audience } });

  it.each([true, false])('preserves ordinary Cancel recipients (expanded: %s)', async (expanded) => {
    const composer = setup(layout, undefined, true, { native: true, withHandle: false });
    await composer.open();
    pasteText(composer.editor(), 'Discard this text');
    addRecipients(composer, oldRecipients, expanded);
    await act(async () => { fireEvent.click(cancel(composer)); });
    await composer.open();
    expect(composer.editor()).not.toHaveTextContent('Discard this text');
    const rows = control(composer, 'email-recipients', 'composer-email-recipients');
    if (expanded) expect(rows).toBeInTheDocument();
    else expect(rows).toBeNull();
    pasteText(composer.editor(), 'New ordinary comment');
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment.mock.calls[0][5]).toEqual(oldRecipients);
  });

  it.each(['organization_private', 'requester'] as const)('uses the displayed %s audience after a successful override', async (audience) => {
    const composer = setup(layout, undefined, true, { defaultAudience: audience });
    act(() => {
      expect(composerHandleRef.current!.prefill({ content: paragraph('Resolution'), audience, resolution: true })).toEqual({ ok: true });
    });
    fireEvent.change(control(composer, 'status-after-posting-select', 'composer-status-after-posting-select'),
      { target: { value: 'status-closed' } });
    composer.checkTicketClosure.mockResolvedValue({ wouldClose: true, allowed: false, failures: [], canOverride: true });
    await act(async () => { fireEvent.click(composer.send()); });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Close anyway' })); });
    expect(control(composer, 'audience-select', 'composer-audience')).toHaveValue(audience);
    pasteText(composer.editor(), 'Comment after close');
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenCalledTimes(1);
    expect(composer.writeComment.mock.calls[0][1]).toBe(audience === 'organization_private');
    expect(composer.writeComment.mock.calls[0][6]).toBe(audience);
  });

  it('keeps an edited draft eligible for a fresh close decision after a deferred check', async () => {
    const resize = classic ? undefined : observeGridWidth();
    const composer = setup(layout, undefined, true, { withHandle: false });
    await resize?.(550, 'narrow');
    await composer.open();
    pasteText(composer.editor(), 'Original resolution');
    fireEvent.change(control(composer, 'status-after-posting-select', 'composer-status-after-posting-select'),
      { target: { value: 'status-closed' } });
    const blocked = { wouldClose: true, allowed: false, failures: [], canOverride: true };
    let resolveCheck!: (result: typeof blocked) => void;
    composer.checkTicketClosure.mockResolvedValue(blocked).mockImplementationOnce(() => new Promise((resolve) => {
      resolveCheck = resolve;
    }));
    fireEvent.click(composer.send());
    await waitFor(() => expect(resolveCheck).toBeDefined());
    pasteText(composer.editor(), ' updated');
    await resize?.(900, 'medium');
    await act(async () => { resolveCheck(blocked); });
    expect(composer.editor()).toHaveTextContent('updated');
    expect(screen.queryByRole('button', { name: 'Close anyway' })).toBeNull();
    await act(async () => { fireEvent.click(composer.send()); });
    const override = await screen.findByRole('button', { name: 'Close anyway' });
    await act(async () => {
      fireEvent.click(override);
      fireEvent.click(override);
    });
    expect(composer.checkTicketClosure).toHaveBeenCalledTimes(2);
    expect(composer.overrideResolution).toHaveBeenCalledTimes(1);
    expect(composer.overrideResolution.mock.calls[0][1]).toContain('updated');
    expect(composer.overrideResolution.mock.calls[0][9]).toMatchObject({ statusId: 'status-closed', overrideCloseRules: true });
    expect(composer.writeComment).not.toHaveBeenCalled();
  });

  it.each(['success', 'cancel', 'failure'] as const)('retains an ordinary blocked resolution through %s', async (outcome) => {
    const resize = classic ? undefined : observeGridWidth();
    const composer = setup(layout, undefined, true, { withHandle: false });
    await resize?.(550, 'narrow');
    await composer.open();
    selectAudience(composer, 'requester');
    pasteText(composer.editor(), 'Ordinary blocked resolution');
    addRecipients(composer, oldRecipients);
    const submittedContent = JSON.stringify(composer.draftContent());
    fireEvent.change(control(composer, 'status-after-posting-select', 'composer-status-after-posting-select'),
      { target: { value: 'status-closed' } });
    fireEvent.click(screen.getByRole('checkbox', { name: "Don't notify the customer" }));
    fireEvent.click(screen.getByRole('checkbox', { name: "Also don't notify agents and watchers" }));
    composer.checkTicketClosure.mockResolvedValue({ wouldClose: true, allowed: false, failures: [], canOverride: true });
    if (outcome === 'failure') composer.overrideResolution.mockRejectedValueOnce(new Error('Override write failed'));
    await act(async () => { fireEvent.click(composer.send()); });
    const override = await screen.findByRole('button', { name: 'Close anyway' });
    expect(composer.writeComment).not.toHaveBeenCalled();
    expect(composer.overrideResolution).not.toHaveBeenCalled();

    await resize?.(900, 'medium');
    expect.soft(composer.editor()).toHaveTextContent('Ordinary blocked resolution');
    await act(async () => {
      if (outcome === 'cancel') fireEvent.click(document.getElementById('ticket-details-close-blocked-cancel')!);
      else {
        fireEvent.click(override);
        fireEvent.click(override);
      }
    });
    if (outcome === 'cancel') {
      expect(composer.overrideResolution).not.toHaveBeenCalled();
    } else {
      expect(composer.overrideResolution).toHaveBeenCalledExactlyOnceWith(
        'ticket-1', submittedContent, false, true, true,
        { suppressContactNotifications: true, suppressInternalNotifications: true }, null,
        oldRecipients, 'requester', expect.objectContaining({
          statusId: 'status-closed', overrideCloseRules: true,
          suppressContactNotifications: true, suppressInternalNotifications: true,
        }),
      );
    }
    if (outcome === 'success') {
      expect(composer.onSaved).toHaveBeenCalled();
      expect(composer.editor()?.textContent?.trim() ?? '').toBe('');
      expect(composer.writeComment).not.toHaveBeenCalled();
    } else {
      expect(composer.editor()).toHaveTextContent('Ordinary blocked resolution');
      expect(getEditor()?.isEditable).toBe(true);
      pasteText(composer.editor(), ' still editable');
      expect(composer.editor()).toHaveTextContent('still editable');
    }
    if (outcome === 'failure') {
      fireEvent.click(document.getElementById('ticket-details-close-blocked-cancel')!);
    }
    await resize?.(1500, 'wide');
    if (resize) expect(composer.editor()).toBeNull();
  });

  describe.each(['button', 'shortcut'] as const)('via %s', (submitMethod) => {
    const submit = async (composer: ReturnType<typeof setup>) => {
      await act(async () => {
        if (submitMethod === 'button') fireEvent.click(composer.send());
        else fireEvent.keyDown(composer.editor(), { key: 'Enter', code: 'Enter', ctrlKey: true });
      });
      expect(composer.writeComment).toHaveBeenCalledTimes(1);
    };

    it.each(['cancel', 'replace', 'replace and add new recipients', 'toggle', 'refuse', 'abandon discard'] as const)(
      'delivers only the recipients owned by the current draft after %s',
      async (transition) => {
        const native = transition === 'toggle';
        const composer = setup(layout, undefined, true, { native, withHandle: !native });
        await composer.open();
        if (!native) selectAudience(composer, 'requester');
        pasteText(composer.editor(), 'Original draft');
        addRecipients(composer, oldRecipients);

        const handle = composerHandleRef.current!;
        const prefill = { content: paragraph('Fresh draft'), audience: 'requester' as const };
        if (transition === 'cancel') {
          await act(async () => { fireEvent.click(cancel(composer)); });
          await composer.prefill(prefill.content, false, false);
        } else if (transition === 'replace' || transition === 'replace and add new recipients') {
          selectAudience(composer, 'organization_private');
          await composer.prefill(prefill.content, true, false);
          if (transition === 'replace and add new recipients') addRecipients(composer, newRecipients);
        } else if (transition === 'toggle') {
          fireEvent.click(control(composer, 'internal-toggle', 'composer-lane-internal'));
          fireEvent.click(control(composer, 'internal-toggle', 'composer-lane-client'));
        } else if (transition === 'refuse') {
          act(() => { expect(handle.prefill(prefill)).toEqual({ ok: false, reason: 'dirty' }); });
        } else {
          await act(async () => {
            fireEvent.change(control(composer, 'editor-attachment-input', 'composer-editor-attachment-input'), {
              target: { files: [new File(['data'], 'attachment.txt', { type: 'text/plain' })] },
            });
          });
          expect(getEditor()?.document.some((block) => block.type === 'file')).toBe(true);
          composer.discardAttachments.mockResolvedValueOnce({
            deletedDocumentIds: [], failures: [{ documentId: 'attachment-document', reason: 'Try again' }],
          });
          await act(async () => { fireEvent.click(cancel(composer)); });
          expect(composer.discardAttachments).toHaveBeenCalledTimes(1);
          expect(composer.editor()).toHaveTextContent('Original draft');
        }

        const keepOriginal = transition === 'toggle' || transition === 'refuse' || transition === 'abandon discard';
        await submit(composer);
        const [content, internal, , , , recipients, audience] = composer.writeComment.mock.calls[0];
        expect(content).toContain(keepOriginal ? 'Original draft' : 'Fresh draft');
        expect(internal).toBe(false);
        expect(audience).toBe(native ? undefined : 'requester');
        expect(recipients).toEqual(keepOriginal ? oldRecipients : transition === 'replace and add new recipients' ? newRecipients : undefined);
      },
    );
  });
});
