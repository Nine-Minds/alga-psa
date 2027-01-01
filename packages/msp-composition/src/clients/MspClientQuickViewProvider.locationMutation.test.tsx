// @vitest-environment jsdom
import React, { useCallback } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientLocationMutation } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import type { ClientLocationView } from '@alga-psa/types';

const secureActions = vi.hoisted(() => ({
  getProjectClientQuickViewTags: vi.fn(async () => []),
  getProjectClientQuickView: vi.fn(),
  getProjectClientQuickViewContacts: vi.fn(async () => []),
  getProjectClientLocationsQuickView: vi.fn(),
  getProjectClientLocationEquipment: vi.fn(async () => null),
  updateProjectClientQuickView: vi.fn(),
  updateProjectClientLocationQuickView: vi.fn(),
  mutateProjectClientLocationQuickView: vi.fn(),
  state: { rows: [] as any[], deny: false, restricted: false },
  renders: 0,
  toast: vi.fn(),
  translate: (key: string, fallback: any) => typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key,
}));
vi.mock('@alga-psa/projects/actions/projectActions', () => secureActions);
vi.mock('@alga-psa/assets/components/equipment/HolderEquipmentSection', () => ({
  HolderEquipmentSection: ({ scopedSource }: { scopedSource: { load: () => Promise<unknown> } }) => (
    <button onClick={() => void scopedSource.load()}>Load scoped equipment</button>
  ),
}));
vi.mock('@alga-psa/sla/actions/slaActions', () => ({ getSlaPolicies: vi.fn(async () => []) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@alga-psa/clients/actions', () => ({
  getClientLocations: vi.fn(async () => { throw new Error('unrestricted location fallback used'); }),
  createClientLocation: vi.fn(), updateClientLocation: vi.fn(), deleteClientLocation: vi.fn(), setDefaultClientLocation: vi.fn(),
  getAllCountries: vi.fn(async () => [{ code: 'US', name: 'United States' }]),
  getTenantDefaultCountry: vi.fn(async () => ({ code: 'US', name: 'United States' })),
}));
vi.mock('@alga-psa/clients/actions/clientBillingProfileActions', () => ({ getClientBillingProfiles: vi.fn(async () => []) }));
vi.mock('@alga-psa/clients/lib/billingHelpers', () => ({ getActiveTaxRegionsAsync: vi.fn(async () => []) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: secureActions.translate }) }));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({ useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }) }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({ ReflectionContainer: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui', () => ({ useToast: () => {
  if (++secureActions.renders > 80) throw new Error('Location loading keeps rerendering');
  return { toast: secureActions.toast };
} }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, title, footer }: any) => isOpen ? <section aria-label={title}>{children}{footer}</section> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, onConfirm, confirmLabel }: any) => isOpen ? <button onClick={onConfirm}>{confirmLabel}</button> : null,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <span>Loading</span> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: ({ children, ...props }: any) => <label {...props}>{children}</label> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: ({ checked, onCheckedChange, ...props }: any) => <input type="checkbox" checked={checked} onChange={(e) => onCheckedChange(e.target.checked)} {...props} /> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ __esModule: true, default: ({ value, onChange, options, id }: any) => <select id={id} value={value} onChange={(e) => onChange(e.target.value, e.target.selectedOptions[0]?.textContent)}>{(options ?? []).map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));

import { useClientCrossFeature } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import ClientLocations from '@alga-psa/clients/components/clients/ClientLocations';
import { MspClientQuickViewProvider } from './MspClientQuickViewProvider';

const initialRows = (): ClientLocationView[] => [{
  location_id: 'location-1', tenant: 'tenant-1', client_id: 'client-1', location_name: 'Head Office',
  address_line1: '1 Main St', address_line2: null, address_line3: null, city: 'Seattle', state_province: 'WA',
  postal_code: '98101', country_code: 'US', country_name: 'United States', region_code: null,
  email: null, phone: null, phone_extension: null, fax: null, fax_extension: null, notes: null,
  is_active: true, is_default: true, is_billing_address: false, is_shipping_address: false,
  created_at: '2026-01-01', updated_at: '2026-01-01', redactedFields: [],
}];

function DrawerLocationSurface() {
  const callbacks = useClientCrossFeature();
  if (!callbacks.loadClientQuickViewLocations || !callbacks.mutateClientQuickViewLocation) {
    throw new Error('Secure client location actions are unavailable');
  }
  const loadLocations = useCallback(() => callbacks.loadClientQuickViewLocations!('client-1', 'project-1'), [callbacks.loadClientQuickViewLocations]);
  const updateLocation = useCallback((locationId: string, patch: any) => callbacks.updateClientQuickViewLocation!('client-1', locationId, patch, 'project-1'), [callbacks.updateClientQuickViewLocation]);
  const mutateLocation = useCallback((mutation: ClientLocationMutation) => callbacks.mutateClientQuickViewLocation!('client-1', mutation, 'project-1'), [callbacks.mutateClientQuickViewLocation]);
  return <ClientLocations
    clientId="client-1"
    sourceProjectId="project-1"
    isEditing
    loadLocations={loadLocations}
    updateLocation={updateLocation}
    mutateLocation={mutateLocation}
  />;
}

function renderDrawer() {
  return render(<MspClientQuickViewProvider><DrawerLocationSurface /></MspClientQuickViewProvider>);
}

beforeEach(() => {
  secureActions.renders = 0;
  secureActions.toast.mockClear();
  secureActions.state = { rows: initialRows(), deny: false, restricted: false };
  vi.clearAllMocks();
  secureActions.getProjectClientLocationsQuickView.mockImplementation(async (clientId: string, projectId?: string) => {
    expect(clientId).toBe('client-1');
    expect(projectId).toBe('project-1');
    return secureActions.state.rows.map((row) => ({ ...row, redactedFields: secureActions.state.restricted ? ['email', 'address_line1'] : row.redactedFields }));
  });
  secureActions.updateProjectClientLocationQuickView.mockReset().mockImplementation(async (_clientId: string, locationId: string, patch: any, projectId?: string) => {
    if (projectId !== 'project-1') throw new Error('source project context missing');
    secureActions.state.rows = secureActions.state.rows.map((row) => row.location_id === locationId ? { ...row, ...patch } : row);
  });
  secureActions.mutateProjectClientLocationQuickView.mockImplementation(async (_clientId: string, mutation: ClientLocationMutation, projectId?: string) => {
    if (secureActions.state.deny) throw new Error('Permission denied: Cannot update client locations');
    if (projectId !== 'project-1') throw new Error('source project context missing');
    if (mutation.kind === 'create') {
      const row = { ...mutation.data, location_id: 'location-new', tenant: 'tenant-1', client_id: 'client-1', is_active: true, created_at: '2026-01-01', updated_at: '2026-01-01', redactedFields: secureActions.state.restricted ? ['email', 'address_line1'] : [] };
      secureActions.state.rows = [...secureActions.state.rows, row];
    } else if (mutation.kind === 'delete') {
      secureActions.state.rows = secureActions.state.rows.filter((row) => row.location_id !== mutation.locationId);
    } else {
      secureActions.state.rows = secureActions.state.rows.map((row) => ({ ...row, is_default: row.location_id === mutation.locationId }));
    }
  });
});
afterEach(() => cleanup());

describe('tickets quick-view provider location mutations in the drawer UI', () => {
  it('requests rendered location equipment through the production action with source project context', async () => {
    secureActions.state.rows[0].quickViewResources = { canReadEquipment: true };
    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Equipment' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Load scoped equipment' }));
    expect(secureActions.getProjectClientLocationEquipment).toHaveBeenCalledExactlyOnceWith(
      'client-1', 'location-1', 'project-1',
    );
  });

  it('creates through the secure action and refreshes the drawer rows', async () => {
    renderDrawer();
    await screen.findByText('Head Office');
    fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
    fireEvent.change(screen.getByLabelText('Location name'), { target: { value: 'Remote Office' } });
    fireEvent.change(screen.getByLabelText(/Address line 1/i), { target: { value: '99 New St' } });
    fireEvent.change(screen.getByLabelText(/City/), { target: { value: 'Portland' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save location' }));
    await screen.findByText('Remote Office');
    await waitFor(() => expect(secureActions.mutateProjectClientLocationQuickView).toHaveBeenCalledWith(
      'client-1', expect.objectContaining({ kind: 'create', data: expect.objectContaining({ address_line1: '99 New St', city: 'Portland', country_code: 'US' }) }), 'project-1'));
    expect(secureActions.getProjectClientLocationsQuickView).toHaveBeenCalledTimes(2);
  });

  it('deletes through the secure action and refreshes the drawer rows', async () => {
    renderDrawer();
    await screen.findByText('Head Office');
    fireEvent.click(screen.getByRole('button', { name: 'Delete location' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByText('No locations added yet');
    expect(secureActions.mutateProjectClientLocationQuickView).toHaveBeenCalledWith('client-1', { kind: 'delete', locationId: 'location-1' }, 'project-1');
    expect(secureActions.getProjectClientLocationsQuickView).toHaveBeenCalledTimes(2);
  });

  it('sets default through the secure action and refreshes the drawer state', async () => {
    secureActions.state.rows = [...initialRows(), { ...initialRows()[0], location_id: 'location-2', location_name: 'Branch Office', is_default: false }];
    renderDrawer();
    await screen.findByText('Branch Office');
    fireEvent.click(screen.getByRole('button', { name: 'Set as default' }));
    await waitFor(() => expect(secureActions.mutateProjectClientLocationQuickView).toHaveBeenCalledWith('client-1', { kind: 'setDefault', locationId: 'location-2' }, 'project-1'));
    await waitFor(() => expect(secureActions.getProjectClientLocationsQuickView).toHaveBeenCalledTimes(2));
    expect(secureActions.state.rows.find((row) => row.location_id === 'location-2')?.is_default).toBe(true);
  });

  it('shows a denied mutation error and does not refresh protected rows', async () => {
    secureActions.state.deny = true;
    renderDrawer();
    await screen.findByText('Head Office');
    fireEvent.click(screen.getByRole('button', { name: 'Delete location' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(secureActions.mutateProjectClientLocationQuickView).toHaveBeenCalledTimes(1));
    expect(secureActions.getProjectClientLocationsQuickView).toHaveBeenCalledTimes(1);
  });

  it('keeps a readable restricted name locked through the lightweight provider and handles a rejected edit', async () => {
    secureActions.state.rows[0].writeRestrictedFields = ['location_name'];
    secureActions.updateProjectClientLocationQuickView.mockResolvedValueOnce({
      actionError: 'You do not have permission to change city.',
    });
    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit location' }));

    const name = screen.getByLabelText('Location name') as HTMLInputElement;
    const city = screen.getByLabelText(/City/) as HTMLInputElement;
    expect(name.value).toBe('Head Office');
    expect(name.disabled).toBe(true);
    fireEvent.change(city, { target: { value: 'Tacoma' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save location' }));
    expect(await screen.findByText('You do not have permission to change city.')).toBeTruthy();
    expect(city.value).toBe('Tacoma');
    expect(secureActions.state.rows[0].city).toBe('Seattle');
    expect(secureActions.toast).not.toHaveBeenCalledWith(expect.objectContaining({ description: 'Location updated successfully' }));

    fireEvent.click(screen.getByRole('button', { name: 'Save location' }));
    await waitFor(() => expect(secureActions.state.rows[0].city).toBe('Tacoma'));
    expect(secureActions.updateProjectClientLocationQuickView).toHaveBeenLastCalledWith(
      'client-1', 'location-1', { city: 'Tacoma' }, 'project-1',
    );
    expect(secureActions.toast).toHaveBeenCalledWith(expect.objectContaining({ description: 'Location updated successfully' }));
  });

  it('keeps restricted fields masked and excludes them from update writes', async () => {
    secureActions.state.restricted = true;
    renderDrawer();
    await screen.findByText('Head Office');
    expect(document.body.textContent).not.toContain('SECRET');
    fireEvent.click(screen.getByRole('button', { name: 'Edit location' }));
    expect((screen.getByLabelText(/Address line 1/i) as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Location name'), { target: { value: 'Restricted Site' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save location' }));
    await screen.findByText('Restricted Site');
    expect(secureActions.updateProjectClientLocationQuickView).toHaveBeenCalledWith('client-1', 'location-1', { location_name: 'Restricted Site' }, 'project-1');
    expect(secureActions.mutateProjectClientLocationQuickView).not.toHaveBeenCalled();
  });
});
