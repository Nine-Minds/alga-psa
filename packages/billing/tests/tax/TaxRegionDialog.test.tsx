// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TaxRegionDialog } from '../../src/components/settings/tax/TaxRegionDialog';
import { createTaxRegion, updateTaxRegion } from '../../src/actions/taxSettingsActions';
import type { ITaxRegion } from '@alga-psa/types';

vi.mock('../../src/actions/taxSettingsActions', () => ({
  createTaxRegion: vi.fn(),
  updateTaxRegion: vi.fn(),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer }: React.PropsWithChildren<{ footer: React.ReactNode }>) => <>{children}{footer}</>,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));

afterEach(cleanup);

it('links both empty fields on the first attempt and removes corrected fields', () => {
  render(<TaxRegionDialog isOpen region={null} onClose={vi.fn()} onSaved={vi.fn()} />);
  const code = screen.getByPlaceholderText(/CA, NY/);
  fireEvent.submit(code.closest('form')!);
  expect(screen.getByRole('button', { name: 'Region code' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Region name' })).toBeTruthy();
  expect(createTaxRegion).not.toHaveBeenCalled();
  fireEvent.change(code, { target: { value: 'CA' } });
  expect(screen.queryByRole('button', { name: 'Region code' })).toBeNull();
});

it('allows editing a legacy region with a long immutable code', async () => {
  const region = { region_code: 'DRAFT-long-code', region_name: 'California', is_active: true } as ITaxRegion;
  vi.mocked(updateTaxRegion).mockResolvedValueOnce(region);
  render(<TaxRegionDialog isOpen region={region} onClose={vi.fn()} onSaved={vi.fn()} />);
  fireEvent.submit(screen.getByDisplayValue('California').closest('form')!);
  await waitFor(() => expect(updateTaxRegion).toHaveBeenCalledWith(region.region_code, {
    region_name: region.region_name, is_active: true,
  }));
});
