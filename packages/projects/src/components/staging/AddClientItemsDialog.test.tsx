// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { addProjectClientItems } from '../../actions/stagingActions';
import AddClientItemsDialog from './AddClientItemsDialog';

vi.mock('../../actions/stagingActions', () => ({
  addProjectClientItems: vi.fn(),
  listProjectClientAssets: vi.fn(async () => []),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ value, options, onValueChange }: any) => (
    <select value={value} onChange={event => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
afterEach(cleanup);

it('links only active fields and adds a described item once during repeated submission', () => {
  vi.mocked(addProjectClientItems).mockReturnValueOnce(new Promise(() => {}));
  render(<AddClientItemsDialog isOpen projectId="project" tasks={[]} onAdded={vi.fn()} onClose={vi.fn()} />);
  const form = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).form!;
  const links = () => Array.from(document.querySelectorAll('[data-field-link]'), link => link.textContent);
  fireEvent.submit(form);
  expect(links()).toEqual(['Asset']);
  fireEvent.change(screen.getByText("One of the client's assets").parentElement!, { target: { value: 'client_item' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Quantity' }), { target: { value: '' } });
  fireEvent.submit(form);
  expect(links()).toEqual(['Description', 'Quantity']);
  expect(addProjectClientItems).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: '  Router  ' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Quantity' }), { target: { value: '2' } });
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(addProjectClientItems).toHaveBeenCalledExactlyOnceWith('project', {
    task_id: null, items: [{ kind: 'client_item', description: 'Router', quantity: 2 }],
  });
});
