// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installRangeGeometry, observeGridWidth, paragraph, pasteText, setup } from '../../../../../packages/tickets/src/components/ticket/__tests__/ticketDetailsComposerFixture';
import { CommentTimeLogFields } from '../../../../../packages/scheduling/src/components/time-management/time-entry/time-sheet/CommentTimeLogFields';

const fetchServices = vi.hoisted(() => vi.fn<() => Promise<{ id: string; name: string }[]>>());
const services = [{ id: 'service', name: 'Support' }];
vi.mock('../../../../../packages/scheduling/src/actions/timeEntryServices', () => ({ fetchServicesForTimeEntry: fetchServices }));
vi.mock('../../../../../packages/scheduling/src/actions/timeEntryServiceDefaults', () => ({ resolveDefaultTicketTimeEntryService: async () => ({ serviceId: 'service' }) }));
vi.mock('../../../../../packages/scheduling/src/actions/timePeriodsActions', () => ({ getTimeEntryUserTimeZone: async () => 'UTC' }));

describe.each(['entry', 'grid'] as const)('comment time from %s', (layout) => {
  beforeEach(() => {
    installRangeGeometry();
    fetchServices.mockReset().mockResolvedValue(services);
  });
  const next = layout === 'entry' ? 'grid' : 'entry';
  const minutes = () => document.querySelector<HTMLInputElement>('[id$="-log-time-duration-minutes"]')!;
  const submit = (composer: ReturnType<typeof setup>) => act(async () => { fireEvent.click(composer.send()); });
  const openTime = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Log time' }));
    await waitFor(() => expect(document.querySelector('[id$="-log-time-service"]')).toHaveTextContent('Support'));
  };

  async function start({ ordinary = false } = {}) {
    const resize = observeGridWidth();
    const composer = setup(layout, undefined, true, { withHandle: !ordinary, renderTimeFields: (props) => <CommentTimeLogFields {...props} /> });
    if (layout === 'grid') await resize(900, 'medium');
    if (ordinary) {
      await composer.open();
      pasteText(composer.editor(), 'Ordinary with time');
    } else {
      await composer.prefill(paragraph('Work completed'), false, false);
    }
    await openTime();
    return { ...composer, resize };
  }

  it('keeps the latest ordinary work description when removing and reopening Log time', async () => {
    const composer = setup(layout, undefined, true, {
      withHandle: false, renderTimeFields: (props) => <CommentTimeLogFields {...props} />,
    });
    const description = () => screen.getByRole('textbox', { name: 'Work description' });
    fireEvent.change(description(), { target: { value: 'Older notes' } });
    await composer.open();
    pasteText(composer.editor(), 'Normal comment');
    await openTime();
    fireEvent.change(minutes(), { target: { value: '19' } });
    fireEvent.change(description(), { target: { value: 'Latest notes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Do not log time' }));
    expect(minutes()).toBeNull();
    expect(description()).toHaveValue('Latest notes');

    await openTime();
    expect(minutes()).not.toHaveValue(19);
    fireEvent.change(minutes(), { target: { value: '23' } });
    await submit(composer);
    expect(composer.writeComment).toHaveBeenCalledTimes(1);
    expect(composer.writeComment.mock.calls[0][9]).toMatchObject({ durationMinutes: 23, workDescription: 'Latest notes' });
  });

  it('retains the actual fields through resize, a failed write and a layout change', async () => {
    const composer = await start();
    fireEvent.change(minutes(), { target: { value: '37' } });
    const description = screen.getAllByRole('textbox', { name: 'Work description' })[0];
    fireEvent.change(description, { target: { value: 'Replaced the drive' } });
    if (layout === 'grid') {
      await composer.resize(550, 'narrow');
      await composer.resize(900, 'medium');
    }
    composer.writeComment.mockResolvedValueOnce(false);
    await submit(composer);
    await composer.switchTo(next);
    if (next === 'grid') {
      await composer.resize(550, 'narrow');
      await composer.resize(900, 'medium');
    }
    expect(minutes()).toHaveValue(37);
    expect(screen.getAllByRole('textbox', { name: 'Work description' })[0]).toHaveValue('Replaced the drive');
    await submit(composer);
    expect(composer.writeComment).toHaveBeenCalledTimes(2);
    for (const call of composer.writeComment.mock.calls) {
      expect(call[9]).toMatchObject({ durationMinutes: 37, workDescription: 'Replaced the drive', serviceId: 'service' });
    }
    expect(composer.onSaved).toHaveBeenCalledTimes(1);
  });

  it('posts the time captured for an override exactly once after remount', async () => {
    const composer = await start({ ordinary: true });
    fireEvent.change(minutes(), { target: { value: '32' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Work description' }), { target: { value: 'Verified the repair' } });
    fireEvent.change(composer.control(layout === 'entry' ? 'status-after-posting-select' : 'composer-status-after-posting-select'),
      { target: { value: 'status-closed' } });
    composer.checkTicketClosure.mockResolvedValue({ wouldClose: true, allowed: false, failures: [], canOverride: true });
    await submit(composer);
    await composer.switchTo(next);
    expect(minutes()).toHaveValue(32);
    const override = await screen.findByRole('button', { name: 'Close anyway' });
    await act(async () => {
      fireEvent.click(override);
      fireEvent.click(override);
    });
    expect(composer.checkTicketClosure.mock.calls[0][3]).toEqual({ resolutionComment: true, timeEntry: true });
    expect(composer.overrideResolution).toHaveBeenCalledTimes(1);
    expect(composer.overrideResolution.mock.calls[0][10]).toMatchObject({ durationMinutes: 32, workDescription: 'Verified the repair' });
    expect(composer.writeComment).not.toHaveBeenCalled();
    expect(composer.onSaved).toHaveBeenCalledTimes(1);
    expect(minutes()).toBeNull();
  });

  it.each(['submit', 'cancel'] as const)('starts an ordinary comment with fresh time after %s', async (exit) => {
    const composer = await start({ ordinary: true });
    fireEvent.change(minutes(), { target: { value: '16' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Work description' }), { target: { value: 'Earlier work' } });
    if (exit === 'submit') await submit(composer);
    else await act(async () => { fireEvent.click(composer.control(layout === 'entry' ? 'cancel-comment-btn' : 'composer-cancel')); });
    await composer.open();
    expect(minutes()).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Work description' })).toHaveValue('Earlier work');
    pasteText(composer.editor(), 'Another comment');
    await submit(composer);
    expect(composer.writeComment).toHaveBeenCalledTimes(exit === 'submit' ? 2 : 1);
    expect(composer.writeComment.mock.calls.at(-1)?.[9]).toBeUndefined();
  });

  it('revalidates a duration edit before the remounted service list arrives', async () => {
    const composer = await start();
    fireEvent.change(minutes(), { target: { value: '27' } });
    let resolveServices!: (result: typeof services) => void;
    fetchServices.mockImplementationOnce(() => new Promise((resolve) => { resolveServices = resolve; }));
    await composer.switchTo(next);
    await waitFor(() => expect(resolveServices).toBeDefined());
    expect(minutes()).toHaveValue(27);
    fireEvent.change(minutes(), { target: { value: '0' } });
    expect(composer.send()).toBeDisabled();
    await act(async () => { fireEvent.keyDown(composer.editor(), { key: 'Enter', code: 'Enter', ctrlKey: true }); });
    expect(composer.writeComment).not.toHaveBeenCalled();
    await act(async () => { resolveServices(services); });
  });

  it('retains incomplete validation for both button and keyboard submission', async () => {
    const composer = await start();
    fireEvent.change(minutes(), { target: { value: '3' } });
    fireEvent.change(minutes(), { target: { value: '0' } });
    const checkBlocked = async () => {
      expect(composer.send()).toBeDisabled();
      await submit(composer);
      await act(async () => { fireEvent.keyDown(composer.editor(), { key: 'Enter', code: 'Enter', ctrlKey: true }); });
      expect(composer.writeComment).not.toHaveBeenCalled();
    };
    await checkBlocked();
    await composer.switchTo(next);
    await checkBlocked();
    expect(minutes()).toHaveValue(0);
    fireEvent.change(minutes(), { target: { value: '21' } });
    await submit(composer);
    expect(composer.writeComment).toHaveBeenCalledTimes(1);
    expect(composer.writeComment.mock.calls[0][9]).toMatchObject({ durationMinutes: 21 });
  });
});
