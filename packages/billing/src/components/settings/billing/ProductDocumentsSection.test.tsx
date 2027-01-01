// @vitest-environment jsdom
import React from 'react';
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const files = Array.from({ length: 20 }, (_, i) => ({ document_id: `file-${i}` }));
const crossFeature = {
  getDocumentsByEntity: vi.fn(async (_id: string, _type: string, _filters?: unknown, page = 1, limit = 15) => ({
    documents: files.slice((page - 1) * limit, page * limit),
  })),
  renderDocuments: ({ documents }: { documents: typeof files }) =>
    <ul>{documents.map((d) => <li key={d.document_id}>{d.document_id}</li>)}</ul>,
};
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({ useDocumentsCrossFeature: () => crossFeature }));
vi.mock('@alga-psa/user-composition/actions/currentUserAction', () => ({ getCurrentUser: async () => ({ user_id: 'u' }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options: { defaultValue: string }) => options.defaultValue }),
}));

import { ProductDocumentsSection } from './ProductDocumentsSection';

it('shows every file of a product, not only the first page', async () => {
  render(<ProductDocumentsSection productId="product-1" />);
  await screen.findByText('file-0');
  expect(screen.getAllByRole('listitem')).toHaveLength(files.length);
});
