import React from 'react';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import DocumentsPage from './DocumentsPage';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      (typeof fallback === 'object' ? fallback.defaultValue : fallback) ?? key,
  }),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ handleError: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user_id: 'user' }),
  getAllUsersBasic: vi.fn().mockRejectedValue(new Error('Failed to load users')),
}));
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: () => ({ value: false, setValue: vi.fn() }),
}));
vi.mock('../actions/documentActions', () => ({
  getDistinctEntityTypes: vi.fn().mockResolvedValue([]),
  getDocumentAssociationEntityTypes: vi.fn().mockResolvedValue([]),
}));
vi.mock('./DocumentFilters', () => ({ default: () => null }));
vi.mock('./Documents', () => ({ default: () => null }));
vi.mock('./DocumentsPageSkeleton', () => ({ default: () => <div>Loading documents</div> }));
vi.mock('./HuduDocumentsTab', () => ({ default: () => null }));
vi.mock('./useHuduDocumentsTab', () => ({
  useHuduDocumentsTab: () => ({ visible: false }),
}));
vi.mock('./settings', () => ({ DocumentTemplatesSettings: () => null }));

it('replaces the skeleton with the initialization error when an action rejects', async () => {
  render(<DocumentsPage />);

  expect(screen.getByText('Loading documents')).toBeTruthy();
  expect(await screen.findByText('Failed to initialize')).toBeTruthy();
  expect(screen.queryByText('Loading documents')).toBeNull();
});
