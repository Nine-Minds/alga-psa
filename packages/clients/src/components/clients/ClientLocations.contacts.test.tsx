/**
 * @vitest-environment jsdom
 *
 * T036/T037: the location card's contact-count chip expands to the people who work there, each
 * name linking to its MSP contact page, and a location the model refuses to delete keeps its card
 * and reports the dependency the model named.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getClientLocations: vi.fn(),
  getClientLocationContacts: vi.fn(),
  deleteClientLocation: vi.fn(),
  setDefaultClientLocation: vi.fn(),
  getAllCountries: vi.fn().mockResolvedValue([]),
  getTenantDefaultCountry: vi.fn().mockResolvedValue(null),
  getActiveTaxRegions: vi.fn().mockResolvedValue([]),
  toast: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: any) => {
    const fallback = typeof options === 'string' ? options : undefined;
    let text: string = fallback
      ?? (typeof options?.count === 'number' && options.count === 1
        ? options?.defaultValue_one
        : options?.defaultValue_other)
      ?? options?.defaultValue
      ?? key;
    for (const [name, value] of Object.entries(options ?? {})) {
      text = text.replace(`{{${name}}}`, String(value));
    }
    return text;
  };
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/clients/actions', () => ({
  getClientLocations: hoisted.getClientLocations,
  getClientLocationContacts: hoisted.getClientLocationContacts,
  createClientLocation: vi.fn(),
  updateClientLocation: vi.fn(),
  deleteClientLocation: hoisted.deleteClientLocation,
  setDefaultClientLocation: hoisted.setDefaultClientLocation,
  getAllCountries: hoisted.getAllCountries,
  getTenantDefaultCountry: hoisted.getTenantDefaultCountry,
}));
vi.mock('../../lib/billingHelpers', () => ({ getActiveTaxRegionsAsync: hoisted.getActiveTaxRegions }));
vi.mock('../../actions/clientBillingProfileActions', () => ({ getClientBillingProfiles: vi.fn().mockResolvedValue([]) }));
vi.mock('@alga-psa/ui', () => ({ useToast: () => ({ toast: hoisted.toast }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => React.createElement('a', { href, ...rest }, children),
}));

import ClientLocations from './ClientLocations';
import { ClientCrossFeatureProvider } from '../../context/ClientCrossFeatureContext';

const warehouse: any = {
  location_id: 'loc-warehouse',
  client_id: 'acme',
  location_name: 'Warehouse',
  address_line1: '9 Dock Rd',
  city: 'Springfield',
  country_code: 'US',
  country_name: 'United States',
  is_active: true,
  is_default: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.getClientLocations.mockResolvedValue([warehouse]);
  hoisted.getClientLocationContacts.mockResolvedValue({
      'loc-warehouse': [
        { contact_name_id: 'contact-1', full_name: 'Dorothy Gale', is_primary: true },
        { contact_name_id: 'contact-2', full_name: 'Toto', is_primary: false },
      ],
  });
});

describe('ClientLocations address', () => {
  const location = {
    ...warehouse,
    address_line1: '2315 W Ayleen St',
    city: 'Tampa',
    postal_code: '33612',
  };

  it.each([' ', '\t', '\n', ' \t\n '])('omits blank address lines containing %j', async (blank) => {
    hoisted.getClientLocations.mockResolvedValueOnce([{
      ...location,
      address_line2: blank,
      address_line3: blank,
      state_province: blank,
    }]);
    render(<ClientLocations clientId="acme" isEditing={false} showContacts={false} />);

    expect(await screen.findByText('2315 W Ayleen St, Tampa, 33612, United States')).toBeInTheDocument();
  });

  it('keeps line three and groups state with postal code', async () => {
    hoisted.getClientLocations.mockResolvedValueOnce([{
      ...location,
      address_line2: 'Building A',
      address_line3: ' Suite 4 ',
      state_province: ' FL ',
    }]);
    render(<ClientLocations clientId="acme" isEditing={false} showContacts={false} />);

    expect(await screen.findByText('2315 W Ayleen St, Building A, Suite 4, Tampa, FL 33612, United States'))
      .toBeInTheDocument();
  });
});

describe('ClientLocations contact chip', () => {
  it('does not request or render the contact roster when contacts are disabled', async () => {
    render(<ClientLocations clientId="acme" isEditing showContacts={false} />);

    expect(await screen.findByText('Warehouse')).toBeInTheDocument();
    expect(hoisted.getClientLocationContacts).not.toHaveBeenCalled();
    expect(screen.queryByText('2 contacts')).not.toBeInTheDocument();
  });

  it('keeps authorized locations and management available after a contact roster rejection', async () => {
    hoisted.getClientLocationContacts.mockRejectedValueOnce(new Error('Contact roster unavailable'));

    await act(async () => { render(<ClientLocations clientId="acme" isEditing />); });

    expect(hoisted.getClientLocationContacts).toHaveBeenCalledWith('acme');
    expect(screen.getByText('Warehouse')).toBeInTheDocument();
    expect(screen.queryByText('2 contacts')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add location/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Edit location' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Delete location' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Set as default' })).toBeEnabled();
    expect(hoisted.toast).not.toHaveBeenCalled();
  });

  it('refreshes locations while a roster is pending and clears contacts from the previous load', async () => {
    hoisted.setDefaultClientLocation.mockResolvedValue(undefined);
    const { reject, promise } = Promise.withResolvers<never>();
    render(<ClientLocations clientId="acme" isEditing />);

    fireEvent.click(await screen.findByRole('button', { name: '2 contacts' }));
    expect(screen.getByText('Dorothy Gale')).toBeInTheDocument();
    hoisted.getClientLocations.mockResolvedValueOnce([{ ...warehouse, is_default: true }]);
    hoisted.getClientLocationContacts.mockReturnValueOnce(promise);

    try {
      fireEvent.click(screen.getByRole('button', { name: 'Set as default' }));

      await waitFor(() => expect(hoisted.getClientLocationContacts).toHaveBeenCalledTimes(2));
      expect(hoisted.setDefaultClientLocation).toHaveBeenCalledWith('loc-warehouse');
      expect(screen.getByText('Warehouse')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /add location/i })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Set as default' })).not.toBeInTheDocument();
      expect(screen.queryByText('2 contacts')).not.toBeInTheDocument();
      expect(screen.queryByText('Dorothy Gale')).not.toBeInTheDocument();
    } finally {
      // Settle the deferred request even when a regression interrupts the assertions.
      await act(async () => { reject(new Error('Contact roster unavailable')); });
    }
    expect(screen.getByText('Warehouse')).toBeInTheDocument();
    expect(screen.queryByText('2 contacts')).not.toBeInTheDocument();
  });

  it('T036: counts the contacts on the card and expands to links to each of them', async () => {
    render(<ClientLocations clientId="acme" isEditing />);

    const chip = await waitFor(() => {
      const found = document.querySelector('#client-location-contact-count-loc-warehouse') as HTMLElement | null;
      expect(found).toBeInTheDocument();
      return found!;
    });
    expect(chip).toHaveTextContent('2 contacts');
    expect(hoisted.getClientLocationContacts).toHaveBeenCalledExactlyOnceWith('acme');
    expect(hoisted.getClientLocations).toHaveBeenCalledExactlyOnceWith('acme');

    // Collapsed by default: the names appear only once the operator asks for them.
    expect(screen.queryByText('Dorothy Gale')).toBeNull();
    fireEvent.click(chip);

    expect(await screen.findByText('Dorothy Gale')).toHaveAttribute('href', '/msp/contacts/contact-1');
    expect(screen.getByText('Toto')).toHaveAttribute('href', '/msp/contacts/contact-2');
    expect(screen.getByText(/• Primary/)).toBeInTheDocument();
  });

  it('keeps the location card editable without contacts and loads form options on demand', async () => {
    hoisted.getClientLocationContacts.mockResolvedValueOnce({});
    render(<ClientLocations clientId="acme" isEditing />);

    expect(await screen.findByText('Warehouse')).toBeInTheDocument();
    expect(document.getElementById('edit-location-loc-warehouse-button')).toBeInTheDocument();
    expect(document.getElementById('client-location-contact-count-loc-warehouse')).toBeNull();
    expect(hoisted.getActiveTaxRegions).not.toHaveBeenCalled();
    expect(hoisted.getAllCountries).not.toHaveBeenCalled();
    expect(hoisted.getTenantDefaultCountry).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
    await waitFor(() => {
      expect(hoisted.getActiveTaxRegions).toHaveBeenCalledTimes(1);
      expect(hoisted.getAllCountries).toHaveBeenCalledTimes(1);
      expect(hoisted.getTenantDefaultCountry).toHaveBeenCalledTimes(1);
    });
    expect(hoisted.getClientLocationContacts).toHaveBeenCalledExactlyOnceWith('acme');
  });

  it('T037: a refused delete reports the dependency and leaves the card in place', async () => {
    hoisted.deleteClientLocation.mockResolvedValue({
      actionError: 'Cannot delete location: it is referenced by 2 contact(s)',
    });

    render(<ClientLocations clientId="acme" isEditing />);

    fireEvent.click(await waitFor(() => {
      const button = document.querySelector('#delete-location-loc-warehouse-button') as HTMLElement | null;
      expect(button).toBeInTheDocument();
      return button!;
    }));
    fireEvent.click(await waitFor(() => {
      const confirm = document.querySelector('#delete-location-confirmation-dialog-confirm') as HTMLElement | null;
      expect(confirm).toBeInTheDocument();
      return confirm!;
    }));

    await waitFor(() => expect(hoisted.toast).toHaveBeenCalledWith(expect.objectContaining({
      description: 'Cannot delete location: it is referenced by 2 contact(s)',
      variant: 'destructive',
    })));
    expect(screen.getByText('Warehouse')).toBeInTheDocument();
  });

  it('expands location equipment via the cross-feature seam when enabled and hides it when showEquipment is false', async () => {
    const renderLocationEquipment = vi.fn(({ locationId }: { locationId: string }) => (
      <div data-testid={`location-eq-${locationId}`}>Held Display</div>
    ));

    const { rerender } = render(
      <ClientCrossFeatureProvider value={{ renderLocationEquipment } as any}>
        <ClientLocations clientId="acme" isEditing={false} />
      </ClientCrossFeatureProvider>,
    );

    const toggle = await waitFor(() => {
      const btn = document.getElementById('client-location-equipment-toggle-loc-warehouse');
      expect(btn).toBeInTheDocument();
      return btn!;
    });
    expect(screen.queryByTestId('location-eq-loc-warehouse')).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByTestId('location-eq-loc-warehouse')).toHaveTextContent('Held Display');
    expect(renderLocationEquipment).toHaveBeenCalledWith({
      locationId: 'loc-warehouse',
      locationName: 'Warehouse',
      clientId: 'acme',
    });

    rerender(
      <ClientCrossFeatureProvider value={{ renderLocationEquipment } as any}>
        <ClientLocations clientId="acme" isEditing={false} showEquipment={false} />
      </ClientCrossFeatureProvider>,
    );
    expect(document.getElementById('client-location-equipment-toggle-loc-warehouse')).toBeNull();
  });
});
