/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { EntraMappingRemapDialog } from './EntraMappingRemapDialog';
import { EntraMappingUnmapDialog } from './EntraMappingUnmapDialog';

const inspect = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/integrations/actions', () => ({ inspectEntraMappingAffectedLinks: inspect }));
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ width, children }: any) => <div role="dialog" data-width={width}>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

afterEach(cleanup);

it.each(['remap', 'unmap'])('%s expands for all affected contacts', async action => {
  const affectedLinks = Array.from({ length: 13 }, (_, index) => ({
    linkId: String(index), fullName: 'Contact ' + index, email: null,
  }));
  inspect.mockResolvedValue({ data: { affectedLinks } });
  const props = {
    isOpen: true,
    onClose: vi.fn(),
    onCompleted: vi.fn(),
    mapping: {
      mappingId: 'mapping',
      managedTenantId: 'directory',
      clientId: 'client',
      clientName: 'Client',
      displayName: 'Directory',
      primaryDomain: null,
    },
  };
  render(action === 'remap'
    ? <EntraMappingRemapDialog {...props} siblingClientIds={[]} />
    : <EntraMappingUnmapDialog {...props} />
  );
  expect(screen.getByRole('dialog').dataset.width).toBe('small');
  const last = await screen.findByText('Contact 12');
  expect(screen.getByRole('dialog').dataset.width).toBe('ordinary');
  expect(last.closest('ul')?.classList.contains('overflow-y-auto')).toBe(true);
  expect(screen.getAllByRole('listitem')).toHaveLength(13);
});
