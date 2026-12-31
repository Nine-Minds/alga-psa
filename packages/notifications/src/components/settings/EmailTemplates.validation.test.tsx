// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EmailTemplates } from './EmailTemplates';
import { updateTenantTemplateAction } from '../../actions';

vi.mock('next-auth/react', () => {
  const data = { user: { tenant: 'tenant' } };
  return { useSession: () => ({ data }) };
});
vi.mock('../../actions', () => ({
  getTemplatesAction: async () => ({
    systemTemplates: [{ id: 1, name: 'ticket', language_code: 'en', category: 'Tickets' }],
    tenantTemplates: [{
      id: 2, name: 'ticket', language_code: 'en', subject: 'New ticket',
      html_content: '<p>Ticket</p>', text_content: 'Ticket',
    }],
  }),
  getEmailBrandingStatusAction: async () => null,
  updateTenantTemplateAction: vi.fn(),
}));
vi.mock('@alga-psa/tenancy/actions/tenant-actions/tenantLocaleActions', () => ({
  getTenantLocaleSettingsAction: async () => ({ defaultLocale: 'en' }),
}));
vi.mock('@alga-psa/user-composition/hooks', () => ({ useUserPreference: () => ({ value: 10 }) }));
vi.mock('@alga-psa/ui/hooks/useListController', () => ({
  useListController: () => ({ query: { values: { languages: ['en'] } } }),
}));
vi.mock('@alga-psa/ui/components/ListFilterToolbar', () => ({ ListFilterToolbar: () => null }));
type Row = { id: string; name: string; type: string };
type Table = {
  data: Row[];
  columns: { kind: string; render: (id: string, row: Row) => React.ReactNode }[];
  onRowClick: (row: Row) => void;
};
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns, onRowClick }: Table) => data.map(row => row.type === 'category'
    ? <button key={row.id} onClick={() => onRowClick(row)}>{row.name}</button>
    : <div key={row.id}>{columns.find(column => column.kind === 'actions')?.render(row.id, row)}</div>),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: React.PropsWithChildren<{ isOpen: boolean; footer: React.ReactNode }>) => isOpen ? <>{children}{footer}</> : null,
  DialogContent: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('./EmailTemplatePreview', () => ({ EmailTemplatePreview: () => null }));
vi.mock('./TemplateVariableReference', () => ({
  VariableReferenceDialog: () => null, TemplateVariablePanel: () => null, getTemplateVariableCompletions: () => [],
}));

afterEach(cleanup);

it('links empty HTML to the editor and only saves the repaired tenant template', async () => {
  render(<EmailTemplates />);
  fireEvent.click(await screen.findByText('Tickets'));
  const control = (id: string) => {
    const element = document.getElementById(id);
    if (!element) throw new Error('Missing template control ' + id);
    return element;
  };
  fireEvent.click(control('edit-template-1'));
  const html = control('html-content');
  fireEvent.change(html, { target: { value: '' } });
  fireEvent.submit(control('edit-template-form'));
  expect(updateTenantTemplateAction).not.toHaveBeenCalled();
  const link = document.querySelector<HTMLElement>('[data-field-link]');
  if (!link) throw new Error('Missing HTML error link');
  fireEvent.click(link);
  expect(document.activeElement).toBe(html);
  fireEvent.change(html, { target: { value: '<p>Updated</p>' } });
  fireEvent.click(control('save-template-btn'));
  await waitFor(() => expect(updateTenantTemplateAction).toHaveBeenCalledExactlyOnceWith(
    2, expect.objectContaining({ html_content: '<p>Updated</p>' }),
  ));
});
