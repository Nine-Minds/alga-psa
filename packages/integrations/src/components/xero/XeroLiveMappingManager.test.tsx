/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

const contextSpy = vi.hoisted(() => vi.fn());
const modulesSpy = vi.hoisted(() => vi.fn());
const actionsMock = vi.hoisted(() => ({
  createExternalEntityMapping: vi.fn(),
  createExternalEntityMappings: vi.fn(),
  deleteExternalEntityMapping: vi.fn(),
  getExternalEntityMappings: vi.fn(),
  getServices: vi.fn(),
  getTaxRegions: vi.fn(),
  getXeroAccounts: vi.fn(),
  getXeroItems: vi.fn(),
  getXeroTaxRates: vi.fn(),
  getXeroTrackingCategories: vi.fn(),
  updateExternalEntityMapping: vi.fn()
}));

vi.mock('@alga-psa/integrations/actions', () => actionsMock);

vi.mock('@alga-psa/integrations/components', () => ({
  AccountingMappingManager: ({ context, modules }: { context: { realmId?: string | null }; modules: unknown[] }) => {
    contextSpy(context);
    modulesSpy(modules);
    return <div data-testid="manager">{String(context.realmId)}</div>;
  }
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key })
}));

import { XeroLiveMappingManager } from './XeroLiveMappingManager';

afterEach(() => {
  cleanup();
  contextSpy.mockClear();
  modulesSpy.mockClear();
  vi.clearAllMocks();
});

describe('XeroLiveMappingManager mapping identity', () => {
  it('persists and loads mappings against the Xero connection id, not the organisation id', () => {
    render(
      <XeroLiveMappingManager
        defaultConnection={{
          connectionId: 'xero-conn-1',
          xeroTenantId: 'org-guid-1',
          tenantName: 'Acme Holdings',
          status: 'connected'
        }}
      />
    );

    const context = contextSpy.mock.calls[0][0];
    expect(context.realmId).toBe('xero-conn-1');
    expect(context.connectionId).toBe('xero-conn-1');
    // The organisation id remains the display value only.
    expect(context.realmDisplayValue).toBe('Acme Holdings');
    expect(screen.getByTestId('manager')).toHaveTextContent('xero-conn-1');
  });

  it('enables unmappedActiveWarning only on the Xero tax-code module and loads summary without calling Xero API', async () => {
    actionsMock.getTaxRegions.mockResolvedValue([
      { region_code: 'DEFAULT', region_name: 'Default', is_active: true },
      { region_code: 'US-NY', region_name: 'New York', is_active: true },
      { region_code: 'US-OLD', region_name: 'Legacy', is_active: false }
    ]);
    actionsMock.getExternalEntityMappings.mockResolvedValue([
      { id: 'm1', alga_entity_id: 'DEFAULT', external_entity_id: 'OUTPUT', deleted_at: null }
    ]);

    render(
      <XeroLiveMappingManager
        defaultConnection={{
          connectionId: 'xero-conn-1',
          xeroTenantId: 'org-guid-1',
          tenantName: 'Acme Holdings',
          status: 'connected'
        }}
      />
    );

    const passedModules = modulesSpy.mock.calls[0][0] as Array<any>;
    const serviceModule = passedModules.find((m) => m.id === 'xero-live-service-mappings');
    const taxModule = passedModules.find((m) => m.id === 'xero-live-tax-code-mappings');
    const discountModule = passedModules.find((m) => m.id === 'xero-live-discount-mappings');

    expect(serviceModule.unmappedActiveWarning).toBeUndefined();
    expect(discountModule.unmappedActiveWarning).toBeUndefined();
    expect(taxModule.unmappedActiveWarning).toBeDefined();
    expect(taxModule.unmappedActiveWarning.alertId).toBe('xero-live-tax-code-unmapped-warning');
    expect(taxModule.unmappedActiveWarning.summaryAlertId).toBe('xero-mapping-unmapped-tax-regions-summary');

    const summary = await taxModule.unmappedActiveWarning.loadSummary({
      realmId: 'xero-conn-1',
      connectionId: 'xero-conn-1'
    });
    expect(actionsMock.getXeroTaxRates).not.toHaveBeenCalled();
    expect(actionsMock.getTaxRegions).toHaveBeenCalledTimes(1);
    expect(actionsMock.getExternalEntityMappings).toHaveBeenCalledWith({
      integrationType: 'xero',
      algaEntityType: 'tax_code',
      externalRealmId: 'xero-conn-1'
    });
    expect(summary.algaEntities).toEqual([
      { id: 'DEFAULT', name: 'Default', active: true, code: 'DEFAULT', baseName: 'Default' },
      { id: 'US-NY', name: 'New York', active: true, code: 'US-NY', baseName: 'New York' },
      { id: 'US-OLD', name: 'Legacy', active: false, code: 'US-OLD', baseName: 'Legacy' }
    ]);
  });
});
