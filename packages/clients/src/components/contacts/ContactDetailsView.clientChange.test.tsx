/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  updateContact: vi.fn(),
  getContactClientChangeImpact: vi.fn(),
  getContactsByClient: vi.fn(async () => []),
  getClientById: vi.fn(async () => null),
}));
vi.mock('@alga-psa/clients/actions', () => actions);
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), goBack: vi.fn() }),
  useClientDrawer: () => null,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options: Record<string, any> = {}) =>
    String(options.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options[name] ?? ''));
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ onSelect }: any) => <button type="button" onClick={() => onSelect('client-2')}>pick Globex</button>,
}));
vi.mock('./ContactDetailsEdit', () => ({ default: () => null }));
vi.mock('../clients/ClientQuickView', () => ({ default: () => null }));
vi.mock('../interactions/InteractionsFeed', () => ({ default: () => null }));
vi.mock('../interactions/QuickAddInteraction', () => ({ QuickAddInteraction: () => null }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({ useDocumentsCrossFeature: () => ({ renderDocuments: () => null }) }));
vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({ default: () => null }));
vi.mock('../../lib/usersHelpers', () => ({ getContactAvatarUrlActionAsync: vi.fn(async () => null) }));

import ContactDetailsView from './ContactDetailsView';

const contact: any = {
  contact_name_id: 'contact-1', full_name: 'Dorothy Gale', email: 'dorothy@oz.test', client_id: 'client-1',
  phone_numbers: [], additional_email_addresses: [], is_inactive: false,
};

async function pickGlobex() {
  render(<ContactDetailsView initialContact={contact} showInteractions={false} showDocuments={false} canUpdateContact />);
  fireEvent.click(document.querySelector('#edit-client-btn')!);
  fireEvent.click(await screen.findByText('pick Globex'));
}

describe('ContactDetailsView client change', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.updateContact.mockImplementation(async (input: any) => ({ ...contact, ...input }));
  });
  afterEach(cleanup);

  it('names the contact groups the move removes and saves only after confirmation', async () => {
    actions.getContactClientChangeImpact.mockResolvedValue({
      locationCount: 0, groups: [{ group_id: 'g1', name: 'Approvers', limits_portal_visibility: false }],
    });
    await pickGlobex();

    expect(await screen.findByText(/This removes the contact from its contact groups: Approvers\./)).toBeInTheDocument();
    expect(actions.updateContact).not.toHaveBeenCalled();
    fireEvent.click(document.querySelector('[id$="client-change-confirm-confirm"]')!);
    await waitFor(() => expect(actions.updateContact).toHaveBeenCalledWith(expect.objectContaining({ client_id: 'client-2' })));
  });

  it('saves straight away when the move removes nothing', async () => {
    actions.getContactClientChangeImpact.mockResolvedValue({ locationCount: 0, groups: [] });
    await pickGlobex();
    await waitFor(() => expect(actions.updateContact).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Change client?')).toBeNull();
  });
});
