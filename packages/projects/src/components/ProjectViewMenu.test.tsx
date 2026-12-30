// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({
  stored: {} as Record<string, unknown>,
  getCurrentUser: vi.fn(async () => ({ user_id: 'u1' })),
  getUserPreferencesBatch: vi.fn(),
  setUserPreference: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/user-composition/actions', () => server);
vi.mock('@alga-psa/list-views/actions/listViewActions', () => ({}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string | { defaultValue?: string }) => (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key }),
}));

import { useUserPreferencesBatch } from '@alga-psa/user-composition/hooks';
import { ProjectViewMenu, PROJECT_VIEW_MENU_PREFERENCES } from './ProjectViewMenu';

function Project({ viewMode }: { viewMode: 'kanban' | 'list' | 'gantt' }) {
  return <ProjectViewMenu viewMode={viewMode} preferences={useUserPreferencesBatch(PROJECT_VIEW_MENU_PREFERENCES)} />;
}

const byId = (id: string) => document.getElementById(`project-view-menu-${id}`)!;
const labels = () => screen.getAllByRole('checkbox').map((option) => (option as HTMLInputElement).labels![0].textContent);

/** Opens the panel as the keyboard does. */
async function openAs(viewMode: 'kanban' | 'list' | 'gantt') {
  const user = userEvent.setup();
  render(<Project viewMode={viewMode} />);
  await waitFor(() => expect(server.getUserPreferencesBatch).toHaveBeenCalled());
  act(() => byId('trigger').focus());
  await user.keyboard('{Enter}');
  return user;
}

/** Tabs to an element in the panel, and fails when that never gets there. */
async function tabTo(user: ReturnType<typeof userEvent.setup>, element: HTMLElement) {
  for (let step = 0; step < 15 && document.activeElement !== element; step += 1) await user.tab();
  expect(document.activeElement).toBe(element);
}

const saved = (key: string, value: unknown) =>
  waitFor(() => expect(server.setUserPreference).toHaveBeenCalledWith('u1', key, value), { timeout: 2000 });

describe('ProjectViewMenu', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    server.stored = {};
    server.getUserPreferencesBatch.mockImplementation(async (_user: string, keys: string[]) =>
      Object.fromEntries(keys.map((key) => [key, server.stored[key]])));
  });
  afterEach(cleanup);

  it('reads every preference under the key it always had', async () => {
    server.stored = {
      project_header_pinned: true,
      project_kanban_zoom_level: 100,
      project_kanban_sticky_status_names: true,
    };
    await openAs('kanban');
    expect(server.getUserPreferencesBatch.mock.calls[0][1]).toEqual([
      'project_header_pinned',
      'project_kanban_zoom_level',
      'project_kanban_sticky_status_names',
      'project_list_density_level',
      'project_gantt_settings',
    ]);
    await waitFor(() => expect((byId('density-increase') as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getAllByRole('checkbox').every((option) => (option as HTMLInputElement).checked)).toBe(true);
  });

  it('kanban: sets the column width, the pinned header and the status names by keyboard', async () => {
    const user = await openAs('kanban');
    expect(labels()).toEqual(['Pin header to top', 'Show sticky status names']);

    await tabTo(user, byId('density-increase'));
    await user.keyboard('{Enter}');
    await saved('project_kanban_zoom_level', 60);
    await tabTo(user, byId('pin-header'));
    await user.keyboard(' ');
    await saved('project_header_pinned', true);
    await tabTo(user, byId('sticky-status-names'));
    await user.keyboard(' ');
    await saved('project_kanban_sticky_status_names', true);
  });

  it('list: sets the density', async () => {
    const user = await openAs('list');
    expect(labels()).toEqual(['Pin header to top']);
    await user.click(byId('density-decrease'));
    await saved('project_list_density_level', 40);
  });

  it('timeline: changes one setting and keeps the others, also those an older document does not name', async () => {
    server.stored = { project_gantt_settings: { zoom: 'day', showRelated: false } };
    const user = await openAs('gantt');
    await waitFor(() => expect(document.getElementById('gantt-zoom-day')?.getAttribute('aria-pressed')).toBe('true'));
    expect(labels()).toEqual(['Pin header to top', 'Blocking links', 'Related links', 'Critical path', 'Hide completed tasks']);

    await user.click(document.getElementById('gantt-zoom-month')!);
    await user.click(screen.getByLabelText('Hide completed tasks'));
    await saved('project_gantt_settings', {
      zoom: 'month', showBlocking: true, showRelated: false, showCriticalPath: false, hideClosed: true,
    });
  });

  it('has no saved views', async () => {
    await openAs('list');
    expect(byId('trigger').textContent).toBe('View');
    expect(byId('content').textContent).not.toMatch(/Default view|My views|Save/);
  });
});
