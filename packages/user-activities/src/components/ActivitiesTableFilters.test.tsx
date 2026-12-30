/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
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
vi.mock('@alga-psa/ui/components/AsyncClientPicker', () => ({
  AsyncClientPicker: ({ id, selectedClientIds, onSelectedClientIdsChange }: any) => (
    <button id={id} data-selected={selectedClientIds.join()} onClick={() => onSelectedClientIdsChange([...selectedClientIds, 'client-2'])} />
  ),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value }: any) => <div id={id} data-testid={id} data-value={value ?? 'all'} />,
}));

import { ClientPickerSearchProvider } from '@alga-psa/ui/context';
import { DEFAULT_ACTIVITY_FILTERS } from '../lib/activityFilterValues';
import { ActivitiesTableFilters } from './filters/ActivitiesTableFilters';

beforeEach(() => window.history.replaceState(null, '', '/msp/user-activities'));
afterEach(cleanup);

const handlers = { onChange: vi.fn(), onAddress: vi.fn(), inAddress: true };

const priorities = [
  { priority_id: 'p1', priority_name: 'High' },
  { priority_id: 'p2', priority_name: 'Low' },
] as any[];

describe('ActivitiesTableFilters priority select', () => {
  it('reflects filters.priorityIds when the prop changes after mount', () => {
    const base = { types: [ActivityType.TICKET] };
    const { rerender, getByTestId } = render(
      <ActivitiesTableFilters filters={base} {...handlers} priorities={priorities} />
    );
    expect(getByTestId('activities-filter-priority-id').getAttribute('data-value')).toBe('all');

    rerender(
      <ActivitiesTableFilters filters={{ ...base, priorityIds: ['p2'] }} {...handlers} priorities={priorities} />
    );
    expect(getByTestId('activities-filter-priority-id').getAttribute('data-value')).toBe('p2');

    rerender(<ActivitiesTableFilters filters={base} {...handlers} priorities={priorities} />);
    expect(getByTestId('activities-filter-priority-id').getAttribute('data-value')).toBe('all');
  });
});

describe('ActivitiesTableFilters address and Reset', () => {
  const filters = { types: [ActivityType.TICKET], isClosed: false, projectTaskTagIds: ['tag-1'], clientId: 'client-1' };

  it('writes the filters to the address, unless they are for this visit only', () => {
    const { unmount } = render(<ActivitiesTableFilters filters={filters} {...handlers} />);
    expect(new URLSearchParams(window.location.search).getAll('types')).toEqual(['ticket']);
    unmount();

    window.history.replaceState(null, '', '/msp/user-activities');
    render(<ActivitiesTableFilters filters={filters} {...handlers} inAddress={false} />);
    expect(window.location.search).toBe('');
  });

  it('takes several clients, and rewrites an older link with one', () => {
    window.history.replaceState(null, '', '/msp/user-activities?types=ticket&clientId=client-1');
    const onChange = vi.fn();
    const { container } = render(
      <ClientPickerSearchProvider value={{ searchClients: vi.fn(async () => ({ clients: [], total: 0 })) as any }}>
        <ActivitiesTableFilters filters={filters} {...handlers} onChange={onChange} />
      </ClientPickerSearchProvider>
    );
    const address = new URLSearchParams(window.location.search);
    expect(address.getAll('clientIds')).toEqual(['client-1']);
    expect(address.has('clientId')).toBe(false);

    const client = container.querySelector<HTMLElement>('#activities-filter-client-ids')!;
    expect(client.dataset.selected).toBe('client-1');
    // Nothing is remembered before the person changes something.
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(client);
    const { clientId: _single, ...rest } = filters;
    expect(onChange).toHaveBeenCalledWith({ ...rest, clientIds: ['client-1', 'client-2'] });
  });

  it('Reset also clears filters that have no control now', () => {
    const onChange = vi.fn();
    const { container } = render(<ActivitiesTableFilters filters={filters} {...handlers} onChange={onChange} />);
    fireEvent.click(container.querySelector('#activities-reset')!);
    expect(onChange).toHaveBeenCalledWith(DEFAULT_ACTIVITY_FILTERS);
  });
});
