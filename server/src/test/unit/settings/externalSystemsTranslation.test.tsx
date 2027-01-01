// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createInstance } = await import('i18next');
  const settings = (await import('../../../../public/locales/de/msp/settings.json')).default;
  const tickets = (await import('../../../../public/locales/de/features/tickets.json')).default;
  const i18n = createInstance();
  await i18n.init({ lng: 'de', resources: { de: { 'msp/settings': settings, 'features/tickets': tickets } } });
  return { useTranslation: (namespace: string) => ({ t: i18n.getFixedT('de', namespace) }) };
});
vi.mock('@alga-psa/tickets/actions/externalLinks/externalLinkActions', () => ({
  listExternalSystems: async () => [
    { key: 'psa_import', label: 'Previous PSA', labelKey: 'externalLinks.previousPsa', isCustom: false },
    { key: 'github', label: 'GitHub', isCustom: false },
    { key: 'custom:example', label: 'Example Custom PSA', isCustom: true },
  ],
  deleteTenantExternalSystem: vi.fn(), upsertTenantExternalSystem: vi.fn(),
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data }: any) =>
  <div>{data.map((row: any) => <span key={row.key}>{row.label}</span>)}</div> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer, width, title }: any) => isOpen
    ? <div role="dialog" aria-label={title} data-width={width}>{children}{footer}</div>
    : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant, ...props }: any) => <button {...props} /> }));
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { upsertTenantExternalSystem } from '@alga-psa/tickets/actions/externalLinks/externalLinkActions';
import settings from '../../../../public/locales/de/msp/settings.json';
import ExternalSystemsSettings from '@/components/settings/general/ExternalSystemsSettings';
import tickets from '../../../../public/locales/de/features/tickets.json';

afterEach(cleanup);
it('translates built-in labels in the tickets namespace and preserves custom labels', async () => {
  render(<ExternalSystemsSettings />);
  expect(await screen.findByText(tickets.externalLinks.previousPsa)).toBeInTheDocument();
  expect(screen.queryByText('Previous PSA')).not.toBeInTheDocument();
  expect(screen.getByText('GitHub')).toBeInTheDocument();
  expect(screen.getByText('Example Custom PSA')).toBeInTheDocument();
});

it('checks the fields on blur and footer submission, then pins a server refusal', async () => {
  const { fields, addButton, dialog } = settings.ticketing.externalSystems;
  const { errors } = tickets.externalLinks;
  render(<ExternalSystemsSettings />);
  fireEvent.click(await screen.findByRole('button', { name: addButton }));
  expect(screen.getByRole('dialog', { name: dialog.addTitle })).toHaveAttribute('data-width', 'small');
  const key = screen.getByRole('textbox', { name: fields.key });
  const label = screen.getByRole('textbox', { name: fields.label });
  const url = screen.getByRole('textbox', { name: fields.urlTemplate });
  expect(key).toHaveAttribute('aria-required', 'true');
  expect(label).toHaveAttribute('aria-required', 'true');
  expect(screen.queryByText(errors.invalidSystemKey)).toBeNull();
  fireEvent.focus(key);
  fireEvent.change(key, { target: { value: 'custom:Bad-Key' } });
  fireEvent.blur(key);
  expect(await screen.findByText(errors.invalidSystemKey)).toBeInTheDocument();
  fireEvent.change(label, { target: { value: '   ' } });
  fireEvent.change(url, { target: { value: 'ftp://example.org' } });
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeEnabled();
  fireEvent.click(save);
  expect(upsertTenantExternalSystem).not.toHaveBeenCalled();
  expect(screen.getByText(errors.systemLabelRequired)).toBeInTheDocument();
  expect(screen.getByText(errors.invalidUrl)).toBeInTheDocument();
  for (const [name, control] of [[fields.key, key], [fields.label, label], [fields.urlTemplate, url]] as const) {
    const link = screen.getByRole('button', { name });
    expect(link).toHaveAttribute('data-field-link');
    fireEvent.click(link);
    expect(control).toHaveFocus();
  }

  vi.mocked(upsertTenantExternalSystem).mockResolvedValueOnce(permissionError(errors.permissionDenied));
  fireEvent.change(key, { target: { value: ' custom:example_2 ' } });
  fireEvent.change(label, { target: { value: ' Example ' } });
  fireEvent.change(url, { target: { value: ' HTTPS://example.org/{external_id} ' } });
  fireEvent.click(save);
  expect(upsertTenantExternalSystem).toHaveBeenCalledExactlyOnceWith({
    key: 'custom:example_2', label: 'Example', url_template: 'HTTPS://example.org/{external_id}',
  });
  expect((await screen.findByText(errors.permissionDenied)).closest('[data-form-error-summary]')).toBeTruthy();
});
