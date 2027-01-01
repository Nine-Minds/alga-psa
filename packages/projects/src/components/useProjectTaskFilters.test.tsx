/* @vitest-environment jsdom */

import React from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTranslation: () => ({ t: (key: string, fallback?: string | { defaultValue?: string }) => (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key }),
}));
vi.mock('../lib/useTaskTypeLabel', () => ({ useTaskTypeLabel: () => (type: { type_name: string }) => type.type_name }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn(async () => new Map()) }));
vi.mock('@alga-psa/teams/actions', () => ({ getTeamAvatarUrlsBatchAction: vi.fn(async () => new Map()) }));

import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useProjectTaskFilters } from './useProjectTaskFilters';

const user = (id: string, first: string) => ({ user_id: id, first_name: first, last_name: 'Smith', tenant: 't', user_type: 'internal', is_inactive: false });
const input = {
  tags: [{ tag_id: 'g1', tag_text: 'urgent' }],
  users: [user('u1', 'Anna'), user('u2', 'Ben')],
  teams: [{ team_id: 'team-1', team_name: 'Field team', tenant: 't', members: [] }],
  priorities: [{ priority_id: 'p1', priority_name: 'High', color: '#f00' }],
  taskTypes: [{ type_id: 'x', type_key: 'bug', type_name: 'Bug', color: '#0f0' }],
} as unknown as Parameters<typeof useProjectTaskFilters>[0];

let result: ReturnType<typeof useProjectTaskFilters>;
function Host() {
  result = useProjectTaskFilters(input);
  return <ListFilterToolbar controller={result.list} />;
}
const control = (id: string) => document.getElementById(id)!;
const picker = 'project-tasks-filter-assignee';

const unfiltered = {
  searchQuery: '', searchWholeWord: false, searchCaseSensitive: false, priorityId: 'all', taskTypeKey: 'all',
  tags: [], agentIds: [], teamIds: [], includeUnassigned: false, primaryAgentOnly: false,
};

beforeEach(() => window.history.replaceState(null, '', '/msp/projects/p1?phaseId=ph1'));
afterEach(cleanup);

describe('the task filters of a project', () => {
  it('starts without a filter and searches on every key, whole words and case included', async () => {
    render(<Host />);
    expect(result.criteria).toEqual(unfiltered);

    fireEvent.change(control('project-tasks-search'), { target: { value: 'Fire' } });
    expect(result.criteria.searchQuery).toBe('Fire');
    fireEvent.click(control('project-tasks-filter-whole-word'));
    fireEvent.click(control('project-tasks-filter-case-sensitive'));
    expect(result.criteria).toMatchObject({ searchWholeWord: true, searchCaseSensitive: true });
    await waitFor(() => expect(window.location.search).toContain('tasks.wholeWord='));
    expect(window.location.search).toContain('phaseId=ph1');

    fireEvent.click(control('project-tasks-reset'));
    expect(result.criteria).toEqual(unfiltered);
    await waitFor(() => expect(window.location.search).toBe('?phaseId=ph1'));
  });

  it('takes agents, teams and unassigned together, and clears them in one step', () => {
    render(<Host />);
    fireEvent.click(control(picker));
    const row = (text: string) => [...document.body.querySelectorAll('span')].filter((span) => span.textContent === text).pop()!;
    fireEvent.click(row('Anna Smith'));
    fireEvent.click(row('Field team'));
    fireEvent.click(row('Unassigned'));
    expect(result.criteria).toMatchObject({ agentIds: ['u1'], teamIds: ['team-1'], includeUnassigned: true });

    fireEvent.click(control(`${picker}-clear-all`));
    expect(result.criteria).toMatchObject({ agentIds: [], teamIds: [], includeUnassigned: false });
  });

  it('offers "primary assignee only" for one agent and drops it for more', () => {
    render(<Host />);
    const primary = () => control('project-tasks-filter-primary-assignee') as HTMLButtonElement;
    expect(primary().disabled).toBe(true);

    act(() => result.list.setFilter('assignee', ['u1']));
    expect(primary().disabled).toBe(false);
    fireEvent.click(primary());
    expect(result.criteria.primaryAgentOnly).toBe(true);

    act(() => result.list.setFilter('assignee', ['u1', 'u2']));
    expect(result.criteria.primaryAgentOnly).toBe(false);
    expect(primary().disabled).toBe(true);
  });

  it('opens with the filters of the address', () => {
    window.history.replaceState(null, '', '/msp/projects/p1?tasks.search=vpn&tasks.assignee=u2&tasks.assignee=team%3Ateam-1&tasks.priority=p1&tasks.type=bug');
    render(<Host />);
    expect(result.criteria).toMatchObject({ searchQuery: 'vpn', agentIds: ['u2'], teamIds: ['team-1'], priorityId: 'p1', taskTypeKey: 'bug' });
  });

  it('counts as filtered for the text and every filter, not for a switch that only says how to match', () => {
    render(<Host />);
    expect(result.hasActiveFilters).toBe(false);
    act(() => result.list.setFilter('wholeWord', true));
    act(() => result.list.setFilter('caseSensitive', true));
    expect(result.hasActiveFilters).toBe(false);

    for (const [key, value] of [['tags', ['urgent']], ['assignee', ['u1']], ['priority', 'p1'], ['type', 'bug']] as const) {
      act(() => result.list.setFilter(key, value as never));
      expect(result.hasActiveFilters, key).toBe(true);
      act(() => result.list.reset());
      expect(result.hasActiveFilters).toBe(false);
    }
    fireEvent.change(control('project-tasks-search'), { target: { value: ' ' } });
    expect(result.hasActiveFilters).toBe(false);
    fireEvent.change(control('project-tasks-search'), { target: { value: 'Fire' } });
    expect(result.hasActiveFilters).toBe(true);
  });
});
