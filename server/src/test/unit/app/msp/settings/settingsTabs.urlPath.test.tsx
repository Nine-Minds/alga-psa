/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { React?: typeof React }).React = React;

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: () => null }),
}));

const t = (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key);
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t }) }));

function tabStub(name: string) {
  return function TabStub() {
    return <div data-testid={`content-${name}`} />;
  };
}

vi.mock('@alga-psa/reference-data/components/settings/NumberingSettings', () => ({ default: tabStub('numbering') }));
vi.mock('@alga-psa/projects/components/settings/projects/ProjectStatusSettings', () => ({
  ProjectStatusSettings: tabStub('project-statuses'),
}));
vi.mock('@alga-psa/projects/components/settings/projects/TenantProjectTaskStatusSettings', () => ({
  TenantProjectTaskStatusSettings: tabStub('task-statuses'),
}));
vi.mock('@alga-psa/projects/components/settings/projects/TaskPrioritySettings', () => ({
  default: tabStub('task-priorities'),
}));
vi.mock('server/src/components/settings/general/InteractionTypeSettings', () => ({ default: tabStub('interaction-types') }));
vi.mock('server/src/components/settings/general/InteractionStatusSettings', () => ({
  default: tabStub('interaction-statuses'),
}));

const { default: ProjectSettings } = await import('@alga-psa/projects/components/settings/ProjectSettings');
const { default: InteractionSettings } = await import('server/src/components/settings/general/InteractionSettings');

function clickTab(label: string) {
  const trigger = screen.getByRole('tab', { name: label });
  // Radix activates on mousedown, and again on focus while the tab is not selected.
  fireEvent.mouseDown(trigger, { button: 0 });
  fireEvent.focus(trigger);
}

// Each of these tabs lives on its own /msp/settings/<id> route. Server actions post to the
// current URL, so a tab click must never move the path off that route.
describe('settings tabs on their own route keep the route path', () => {
  afterEach(() => {
    cleanup();
  });

  it('project settings: a section click keeps /msp/settings/projects', () => {
    window.history.replaceState({}, '', '/msp/settings/projects');
    render(<ProjectSettings />);

    clickTab('Task statuses');

    expect(screen.getByTestId('content-task-statuses')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/msp/settings/projects');
    expect(window.location.search).toBe('?section=task-statuses');

    clickTab('Project numbering');

    expect(window.location.pathname).toBe('/msp/settings/projects');
    expect(window.location.search).toBe('');
  });

  it('project settings: shows the list of external systems its host brings, and no tab without it', () => {
    window.history.replaceState({}, '', '/msp/settings/projects');
    const { rerender } = render(<ProjectSettings />);
    expect(screen.queryByRole('tab', { name: 'External systems' })).not.toBeInTheDocument();

    rerender(<ProjectSettings externalSystemsTab={<div data-testid="content-external-systems" />} />);
    clickTab('External systems');

    expect(screen.getByTestId('content-external-systems')).toBeInTheDocument();
    expect(window.location.search).toBe('?section=external-systems');
  });

  it('interaction settings: a section click keeps /msp/settings/interactions', () => {
    window.history.replaceState({}, '', '/msp/settings/interactions');
    render(<InteractionSettings />);

    clickTab('interactions.tabs.statuses');

    expect(screen.getByTestId('content-interaction-statuses')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/msp/settings/interactions');
    expect(window.location.search).toBe('?section=interaction-statuses');

    clickTab('interactions.tabs.types');

    expect(window.location.pathname).toBe('/msp/settings/interactions');
    expect(window.location.search).toBe('');
  });
});
