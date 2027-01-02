/* @vitest-environment jsdom */
/** The chips of the board and the list: one read per project, kept in step with the task that is open. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const getProjectTaskLinkChips = vi.hoisted(() => vi.fn());
vi.mock('../../actions/externalLinks/externalLinkActions', () => ({ getProjectTaskLinkChips }));

import { useTaskLinkChips } from '../useTaskLinkChips';

const chip = (link_id: string) => ({
  link_id, system: 'jira', external_id: link_id.toUpperCase(), realm: null, title: null, external_status: 'To Do',
  display: { label: 'Jira', icon: 'Kanban', href: `https://acme.atlassian.net/browse/${link_id}` },
});
const link = (link_id: string, overrides: Record<string, unknown> = {}) =>
  ({ ...chip(link_id), entity_type: 'project_task', relationship: 'mirror', ...overrides }) as any;

/** A read that the test answers when it wants to. */
function pendingRead() {
  let answer!: (chips: unknown) => void;
  getProjectTaskLinkChips.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  return (chips: unknown) => act(async () => { answer(chips); });
}
const show = (enabled = true) => renderHook(
  ({ projectId }) => useTaskLinkChips(projectId, enabled), { initialProps: { projectId: 'p1' } },
);

beforeEach(() => { getProjectTaskLinkChips.mockReset(); });

describe('useTaskLinkChips', () => {
  it('loads the chips of the project, and takes over what an open task reports', async () => {
    getProjectTaskLinkChips.mockResolvedValue({ t1: [chip('ops-1')], t2: [chip('ops-2')] });
    const { result } = show();
    await waitFor(() => expect(result.current[0]).toEqual({ t1: [chip('ops-1')], t2: [chip('ops-2')] }));

    act(() => result.current[1]('t1', [
      link('ops-3'),
      link('ops-4', { relationship: 'origin' }),
      link('ops-5', { relationship: 'reference' }),
      link('ops-6', { entity_type: 'project_task_comment' }),
    ]));
    expect(result.current[0]).toEqual({ t1: [chip('ops-4'), chip('ops-3')], t2: [chip('ops-2')] });
    act(() => result.current[1]('t1', []));
    expect(result.current[0]).toEqual({ t1: [], t2: [chip('ops-2')] });
    expect(getProjectTaskLinkChips).toHaveBeenCalledTimes(1);
  });

  it('keeps the report of an open task that came before the project was read', async () => {
    const answer = pendingRead();
    const { result } = show();
    act(() => result.current[1]('t1', [link('ops-new')]));
    await answer({ t1: [chip('ops-old')], t2: [chip('ops-2')] });
    expect(result.current[0]).toEqual({ t1: [chip('ops-new')], t2: [chip('ops-2')] });
  });

  it('drops the chips, and a late answer, of the project that was left', async () => {
    const answerFirst = pendingRead();
    const { result, rerender } = show();
    await waitFor(() => expect(getProjectTaskLinkChips).toHaveBeenCalledWith('p1'));
    getProjectTaskLinkChips.mockResolvedValueOnce({ t9: [chip('ops-9')] });
    rerender({ projectId: 'p2' });
    await waitFor(() => expect(result.current[0]).toEqual({ t9: [chip('ops-9')] }));
    await answerFirst({ t1: [chip('ops-1')] });
    expect(result.current[0]).toEqual({ t9: [chip('ops-9')] });
  });

  it('shows no chips when the read is refused, and asks for none where links are not offered', async () => {
    const answer = pendingRead();
    const { result } = show();
    await answer({ permissionError: 'Permission denied' });
    expect(result.current[0]).toEqual({});
    getProjectTaskLinkChips.mockClear();
    expect(show(false).result.current[0]).toEqual({});
    expect(getProjectTaskLinkChips).not.toHaveBeenCalled();
  });
});
