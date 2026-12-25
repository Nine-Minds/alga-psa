// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ActivityType } from '@alga-psa/types';

const { list, update, handleError } = vi.hoisted(() => ({ list: vi.fn(), update: vi.fn(), handleError: vi.fn() }));
vi.mock('@alga-psa/reference-data/actions/priorityActions', () => ({ getPrioritiesByBoardType: list, getAllPriorities: vi.fn() }));
vi.mock('@alga-psa/user-activities/actions', () => ({ updateActivityPriorityById: update }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ handleError }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_key: string, options: any) => options?.defaultValue ?? _key }) }));
import { InlinePriorityPicker } from './InlinePriorityPicker';

const custom = [{ priority_id: 'custom-priority', priority_name: 'Custom priority' }];
const itil = [{ priority_id: 'itil-priority', priority_name: 'ITIL priority' }];
const activity = (boardId: string) => ({ id: 'ticket', type: ActivityType.TICKET, boardId, priorityName: 'Current' }) as any;
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Current' }));
beforeEach(() => { list.mockReset(); });
afterEach(cleanup);

it('T178: reloading after a board move replaces the options with the destination family', async () => {
  list.mockImplementation(async (boardId: string) => boardId === 'custom' ? custom : itil);
  const view = render(<InlinePriorityPicker activity={activity('custom')} />);
  open();
  expect(await screen.findByRole('button', { name: 'Custom priority' })).toBeTruthy();
  view.rerender(<InlinePriorityPicker activity={activity('itil')} />);
  expect(await screen.findByRole('button', { name: 'ITIL priority' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Custom priority' })).toBeNull();
  expect(list.mock.calls).toEqual([['custom', 'ticket'], ['itil', 'ticket']]);
});

it('refreshes an unchanged board id on reopen and on remount after a type switch', async () => {
  list.mockResolvedValue(custom);
  const view = render(<InlinePriorityPicker activity={activity('board')} />);
  open();
  await screen.findByRole('button', { name: 'Custom priority' });
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  list.mockResolvedValue(itil);
  open();
  await screen.findByRole('button', { name: 'ITIL priority' });
  expect(screen.queryByRole('button', { name: 'Custom priority' })).toBeNull();
  view.unmount();
  list.mockResolvedValue(custom);
  render(<InlinePriorityPicker activity={activity('board')} />);
  open();
  await screen.findByRole('button', { name: 'Custom priority' });
  expect(screen.queryByRole('button', { name: 'ITIL priority' })).toBeNull();
  expect(list).toHaveBeenCalledTimes(3);
});

it('ignores a delayed response for the previous board', async () => {
  let resolveOld!: (rows: any[]) => void;
  list.mockImplementation((boardId: string) => boardId === 'custom' ? new Promise(resolve => { resolveOld = resolve; }) : Promise.resolve(itil));
  const view = render(<InlinePriorityPicker activity={activity('custom')} />);
  open();
  view.rerender(<InlinePriorityPicker activity={activity('itil')} />);
  await screen.findByRole('button', { name: 'ITIL priority' });
  await act(async () => resolveOld(custom));
  expect(screen.getByRole('button', { name: 'ITIL priority' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Custom priority' })).toBeNull();
});

it('tells the user when the change is refused', async () => {
  list.mockResolvedValue(custom);
  const refusal = new Error('Permission denied: Cannot update project');
  update.mockRejectedValue(refusal);
  const onPriorityChange = vi.fn();
  render(<InlinePriorityPicker activity={activity('board')} onPriorityChange={onPriorityChange} />);
  open();
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Custom priority' })); });
  expect(handleError).toHaveBeenCalledWith(refusal, 'Failed to update item.');
  expect(onPriorityChange).not.toHaveBeenCalled();
});
