// @vitest-environment jsdom
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ services: vi.fn(), upgrades: vi.fn(), upgrade: vi.fn() }));
vi.mock('@alga-psa/client-portal/actions', () => ({
  getActiveServices: mocks.services, getServiceUpgrades: mocks.upgrades, upgradeService: mocks.upgrade, downgradeService: vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => ({ locale: 'de' }),
  useTranslation: (namespace: string) => ({ t: (key: string, options?: any) => {
    const resources = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../../server/public/locales/de', `${namespace}.json`), 'utf8'));
    return key.split('.').reduce((value: any, part: string) => value?.[part], resources)
      ?? (typeof options === 'string' ? options : options?.defaultValue) ?? key;
  } }),
}));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Table', () => ({ Table: ({ children }: any) => <table>{children}</table> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ children, isOpen }: any) => isOpen ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
import ServicesSection from './ServicesSection';

afterEach(cleanup);
describe('active services localized billed cadence', () => {
  it('keeps a refused plan change in the translated dialog summary', async () => {
    mocks.services.mockResolvedValue([{
      id: 'service', name: 'Support', status: 'active', canManage: true,
      billing: { type: 'Fixed', frequency: 'monthly', isCustom: false },
      rate: { amount: '90000', currencyCode: 'EUR', isCustom: false },
    }]);
    mocks.upgrades.mockResolvedValue([{ id: 'upgrade', name: 'Premium', rate: { amount: '95000' } }]);
    mocks.upgrade.mockResolvedValue({ actionError: 'Service upgrade functionality is temporarily unavailable.', messageKey: 'client-portal:errors.account.serviceUpgradeUnavailable' });
    render(<ServicesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Verwalten' }));
    fireEvent.click((await screen.findByRole('dialog')).querySelector('button')!);
    const message = await screen.findByText(/Das Höherstufen von Services/);
    expect(message.closest('[data-form-error-summary]')).toBeTruthy();
    expect(mocks.upgrade).toHaveBeenCalledWith('service', 'upgrade');
  });

  it.each([['monthly', 'Monatlich'], ['quarterly', 'Vierteljährlich'], ['bi-weekly', 'Zweiwöchentlich']])(
    'formats %s and contract currency in the table and manage dialog', async (frequency, label) => {
      mocks.services.mockResolvedValue([{
        id: 'service', name: 'Support', description: '', status: 'active', canManage: true,
        billing: { type: 'Fixed', frequency, isCustom: false },
        rate: { amount: '90000', currencyCode: 'EUR', isCustom: false },
      }]);
      mocks.upgrades.mockResolvedValue([]);
      render(<ServicesSection />);
      const amount = new Intl.NumberFormat('de', { style: 'currency', currency: 'EUR' }).format(900);
      await waitFor(() => expect(screen.getByText(`${amount} / ${label}`, { normalizer: (text) => text })).toBeTruthy());
      expect(screen.queryByText(/per monthly|Fixed -/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Verwalten' }));
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
      expect(screen.getAllByText(`${amount} / ${label}`, { normalizer: (text) => text })).toHaveLength(2);
    },
  );
});
