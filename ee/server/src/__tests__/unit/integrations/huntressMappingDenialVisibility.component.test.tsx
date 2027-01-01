/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  list: vi.fn(async () => [{ mapping_id: 'mapping-1', client_id: null, external_organization_name: 'Fixture org' }]),
  update: vi.fn(),
}));

vi.mock('../../../lib/actions/integrations/huntressActions', () => ({
  getHuntressOrganizationMappings: actions.list,
  syncHuntressOrganizationMappings: vi.fn(),
  updateHuntressOrganizationMapping: actions.update,
}));
vi.mock('@alga-psa/clients/actions', () => ({ getAllContacts: async () => [] }));
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('@alga-psa/ui/hooks/useClientNames', () => ({
  lookupClientsByIds: async () => [],
  useClientNames: () => ({ clients: {} }),
}));
vi.mock('@alga-psa/ui/context', () => ({ useQuickAddClient: () => ({ renderQuickAddContact: () => null }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => <div>{columns
    .filter((column: any) => column.dataIndex === 'client_id')
    .map((column: any) => <div key="client">{column.render(null, data[0])}</div>)}</div>,
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ onSelect }: any) => <button onClick={() => onSelect('client-b')}>Pick client</button>,
}));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmUserContactMappingPanel', () => ({
  buildRmmPeopleModeOptions: () => [], RmmUserContactMappingPanel: () => null,
}));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog', () => ({
  RmmOrganizationClientChangeDialog: () => null,
}));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmOrganizationBillingProfileSelect', () => ({
  RmmOrganizationBillingProfileSelect: () => null,
}));

import HuntressOrganizationMappingManager from '../../../components/settings/integrations/huntress/OrganizationMappingManager';

describe('Huntress organization mapping denial', () => {
  afterEach(cleanup);

  it('keeps the refusal on screen instead of reloading over it', async () => {
    actions.update.mockResolvedValue({ success: false, error: 'Mapping not found' });
    const onMappingChanged = vi.fn();
    render(<HuntressOrganizationMappingManager onMappingChanged={onMappingChanged} />);
    fireEvent.click(await screen.findByText('Pick client'));
    await screen.findByText('That mapping no longer exists. Refresh and try again.');
    await waitFor(() => expect(actions.update).toHaveBeenCalledOnce());
    expect(actions.list).toHaveBeenCalledOnce();
    expect(onMappingChanged).not.toHaveBeenCalled();
    expect(screen.getByText('That mapping no longer exists. Refresh and try again.')).toBeTruthy();
  });
});
