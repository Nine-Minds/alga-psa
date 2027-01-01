/* @vitest-environment jsdom */
/**
 * alga-2026-0003109, on the list-controller bar: the board, status, tag and project controls stay in
 * the row while their lists load (disabled, "Loading…") instead of popping in late, and hide only
 * when a loaded list is empty.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ActivityType } from '@alga-psa/types';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_k: string, o: any) => o?.defaultValue ?? _k }),
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10) }),
  useOptionalI18n: () => null,
}));
vi.mock('@alga-psa/ui/components/AsyncClientPicker', () => ({ AsyncClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));

import { ClientPickerSearchProvider } from '@alga-psa/ui/context';
import { ActivitiesTableFilters } from './filters/ActivitiesTableFilters';

beforeEach(() => window.history.replaceState(null, '', '/msp/user-activities'));
afterEach(cleanup);

const handlers = { onChange: vi.fn(), onAddress: vi.fn(), inAddress: true };
const filters = { types: [ActivityType.TICKET, ActivityType.PROJECT_TASK] };
// The list-filter keys the bar uses for each list control.
const KEYS = ['boards', 'ticketStatuses', 'ticketTags', 'projects', 'taskTags'];
const allLoading = { boards: true, ticketStatuses: true, ticketTags: true, projects: true, projectTaskTags: true };
const allLoaded = { boards: false, ticketStatuses: false, ticketTags: false, projects: false, projectTaskTags: false };
const lists = {
  boards: [{ board_id: 'b1', board_name: 'Support' }],
  ticketStatuses: [{ status_id: 's1', name: 'Open', board_id: 'b1' } as any],
  ticketTags: [{ tag_id: 't1', tag_text: 'vip', tagged_type: 'ticket' } as any],
  projects: [{ project_id: 'p1', project_name: 'Migration', is_inactive: false, phases: [] } as any],
  projectTaskTags: [{ tag_id: 't2', tag_text: 'bug', tagged_type: 'project_task' } as any],
};

const cell = (container: HTMLElement, key: string) => container.querySelector<HTMLElement>(`[data-list-filter="${key}"]`);
const trigger = (container: HTMLElement, key: string) => cell(container, key)?.querySelector<HTMLButtonElement>('button') ?? null;

describe('ActivitiesTableFilters option loading states', () => {
  it('while lists load: every list control is in the row, disabled, saying "Loading…"', () => {
    const { container } = render(<ActivitiesTableFilters filters={filters} {...handlers} loading={allLoading} />);
    for (const key of KEYS) {
      const button = trigger(container, key);
      expect(button, key).not.toBeNull();
      expect(button!.disabled, key).toBe(true);
      expect(button!.textContent, key).toContain('Loading…');
    }
  });

  it('keeps the other controls interactive while lists load', () => {
    const search = vi.fn(async () => ({ clients: [], total: 0 })) as any;
    const { container } = render(
      <ClientPickerSearchProvider value={{ searchClients: search }}>
        <ActivitiesTableFilters filters={filters} {...handlers} loading={allLoading} />
      </ClientPickerSearchProvider>
    );
    expect(cell(container, 'due')).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-list-filter="types"] button')!.disabled).toBe(false);
  });

  it('a loaded empty list hides its control', () => {
    const { container } = render(<ActivitiesTableFilters filters={filters} {...handlers} loading={allLoaded} />);
    for (const key of KEYS) expect(cell(container, key), key).toBeNull();
  });

  it('a loaded list with options enables its control', () => {
    const { container } = render(<ActivitiesTableFilters filters={filters} {...handlers} loading={allLoaded} {...lists} />);
    for (const key of KEYS) {
      const button = trigger(container, key);
      expect(button, key).not.toBeNull();
      expect(button!.disabled, key).toBe(false);
      expect(button!.textContent, key).not.toContain('Loading…');
    }
  });

  it('lists load independently: loaded controls are enabled while another still loads', () => {
    const { container } = render(
      <ActivitiesTableFilters filters={filters} {...handlers} loading={{ ...allLoaded, projects: true }} {...lists} />
    );
    expect(trigger(container, 'boards')!.disabled).toBe(false);
    expect(trigger(container, 'projects')!.disabled).toBe(true);
  });

  it('a type that is not shown has no list controls, loading or not', () => {
    const { container } = render(
      <ActivitiesTableFilters filters={{ types: [ActivityType.SCHEDULE] }} {...handlers} loading={allLoading} />
    );
    for (const key of KEYS) expect(cell(container, key), key).toBeNull();
  });

  it('a saved choice stays in the value while its list loads', () => {
    window.history.replaceState(null, '', '/msp/user-activities');
    const { container } = render(
      <ActivitiesTableFilters filters={{ ...filters, ticketBoardIds: ['b1'] } as any} {...handlers} loading={allLoading} />
    );
    expect(new URLSearchParams(window.location.search).getAll('boards').join()).toContain('b1');
    expect(trigger(container, 'boards')!.disabled).toBe(true);
  });
});
