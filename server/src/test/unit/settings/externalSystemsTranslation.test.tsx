// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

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
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: () => null, DialogContent: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant, ...props }: any) => <button {...props} /> }));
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
