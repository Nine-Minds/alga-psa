// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DataTable } from './DataTable';
import { TableColumnChooser, TableColumnFilter } from './TableColumnControls';
import { multiSelectFilter, textFilter } from './ListFilters';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string; name?: string; column?: string }) =>
      options?.defaultValue?.replace('{{name}}', options.name ?? '').replace('{{column}}', options.column ?? '') ?? '',
  }),
}));
afterEach(cleanup);

it('keeps filtering independent of sorting, including clicks inside the portal', () => {
  const onSortChange = vi.fn();
  const onChange = vi.fn();
  const clear = vi.fn();
  const filter = multiSelectFilter({ key: 'state', name: 'State', options: [
    { value: 'active', label: 'Active' }, { value: 'retired', label: 'Retired' },
  ] });
  render(<DataTable id="devices" data={[{ state: 'active' }]} compact manualSorting pagination={false}
    sortBy="state" sortDirection="asc" onSortChange={onSortChange}
    columns={[{ title: 'State', dataIndex: 'state' }]}
    headerAction={id => <TableColumnFilter columnId={id} bound={{
      filter, id: 'state', active: true, value: ['active'], onChange, clear,
    }} />} />);
  fireEvent.click(screen.getByRole('button', { name: 'Filter State' }));
  fireEvent.click(screen.getByLabelText('Retired'));
  expect(onChange).toHaveBeenCalledWith(['active', 'retired']);
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(clear).toHaveBeenCalledOnce();
  expect(onSortChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'State' }));
  expect(onSortChange).toHaveBeenCalledWith('state', 'desc');
});

it('commits a text filter on Enter', () => {
  const onChange = vi.fn();
  render(<TableColumnFilter columnId="name" bound={{
    filter: textFilter({ key: 'name', name: 'Name' }), id: 'name', active: false, value: '', onChange, clear: vi.fn(),
  }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Filter Name' }));
  const field = screen.getByRole('textbox');
  fireEvent.change(field, { target: { value: 'desktop' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(onChange).toHaveBeenCalledWith('desktop');
});

it('reorders, hides, and restores columns while retaining one data column', () => {
  const columns = [{ key: 'name', label: 'Name' }, { key: 'client', label: 'Client' }];
  function Example() {
    const [visible, setVisible] = React.useState(['name', 'client']);
    return <TableColumnChooser id="example" columns={columns} visible={visible}
      onChange={setVisible} onReset={() => setVisible(['name', 'client'])} />;
  }
  render(<Example />);
  fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
  fireEvent.click(screen.getByRole('button', { name: 'Move Client up' }));
  expect(screen.getAllByRole('checkbox')[0].id).toBe('example-checkbox-client');
  fireEvent.click(screen.getByLabelText('Client'));
  expect((screen.getByLabelText('Name') as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
  expect((screen.getByLabelText('Client') as HTMLInputElement).checked).toBe(true);
});
