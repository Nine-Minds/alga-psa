/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const preview = vi.hoisted(() => vi.fn(async (_content: string) => ({ actionError: 'stop here' })));
vi.mock('@alga-psa/integrations/actions', () => ({ previewXeroCsvTaxImport: preview, executeXeroCsvTaxImport: vi.fn() }));
vi.mock('@alga-psa/ui/lib', () => ({ useCurrencyFormat: () => ({ money: String }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? '' }),
}));

import { XeroCsvTaxImportPanel } from './XeroCsvTaxImportPanel';

afterEach(cleanup);

it('reads a file saved as Windows-1252', async () => {
  const bytes = Uint8Array.from(Buffer.from('Contact,Tax\nMüller GmbH,1.90\n', 'latin1'));
  const file = Object.assign(new File([bytes], 'xero.csv', { type: 'text/csv' }), { arrayBuffer: async () => bytes.buffer });
  const { container } = render(<XeroCsvTaxImportPanel />);
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
  await screen.findByText('xero.csv');
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Validate' });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  await waitFor(() => expect(preview).toHaveBeenCalledWith('Contact,Tax\nMüller GmbH,1.90\n'));
});
