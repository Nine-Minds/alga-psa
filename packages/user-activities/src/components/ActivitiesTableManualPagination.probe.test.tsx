/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, within } from '@testing-library/react';
import { DataTable } from '@alga-psa/ui/components/DataTable';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? '' }),
}));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('Activities manual pagination contract with the real DataTable', () => {
  it('renders the supplied visible page when totalItems enables manual pagination', () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      id: `activity-${index + 10}`,
      title: `Activity ${index + 10}`,
    }));
    const { container } = render(
      <DataTable
        id="activities-manual-page"
        data={rows}
        columns={[{ title: 'Activity', dataIndex: 'title' }]}
        pagination
        currentPage={2}
        pageSize={10}
        totalItems={2001}
      />
    );

    const body = within(container.querySelector('tbody')!);
    expect(body.getAllByRole('row')).toHaveLength(10);
    expect(body.getAllByRole('row')[0].textContent).toContain('Activity 10');
    expect(body.getAllByRole('row')[9].textContent).toContain('Activity 19');
  });
});
