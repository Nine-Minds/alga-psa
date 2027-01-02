// @vitest-environment jsdom
import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DataTable } from './DataTable';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string; count?: number }) =>
      options?.defaultValue?.replace('{{count}}', String(options.count)) ?? '',
  }),
}));

const rows = Array.from({ length: 23 }, (_, index) => ({ id: String(index), name: `Row ${index}` }));
const columns = [{ title: 'Name', dataIndex: 'name' }];

describe('DataTable with pagination off', () => {
  it('renders every row rather than the first page', () => {
    render(<DataTable id="unpaged" data={rows} columns={columns} pagination={false} />);
    expect(document.querySelectorAll('tbody tr')).toHaveLength(23);
    expect(document.querySelector('#unpaged-pagination')).toBeNull();
  });

  it('still pages at pageSize when pagination is on', () => {
    render(<DataTable id="paged" data={rows} columns={columns} />);
    expect(document.querySelectorAll('tbody tr')).toHaveLength(10);
  });
});
