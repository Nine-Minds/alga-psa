import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getAllUsersBasic } from '@alga-psa/user-composition/actions';
import { getDistinctEntityTypes, getDocumentAssociationEntityTypes } from '../actions/documentActions';
import DocumentsPage from './DocumentsPage';

const { filterProps, german } = vi.hoisted(() => ({
  filterProps: vi.fn(),
  german: {} as Record<string, string>,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      german[key] ?? (typeof fallback === 'object' ? fallback.defaultValue : fallback) ?? key,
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
vi.mock('./DocumentFilters', () => ({
  default: (props: unknown) => {
    filterProps(props);
    return null;
  },
}));
vi.mock('./Documents', () => ({ default: () => null }));
vi.mock('./DocumentsPageSkeleton', () => ({ default: () => <div>Loading documents</div> }));
vi.mock('./HuduDocumentsTab', () => ({ default: () => null }));
vi.mock('./useHuduDocumentsTab', () => ({
  useHuduDocumentsTab: () => ({ visible: false }),
}));
vi.mock('./settings', () => ({ DocumentTemplatesSettings: () => null }));

afterEach(cleanup);

it('replaces the skeleton with the initialization error when an action rejects', async () => {
  render(<DocumentsPage />);

  expect(screen.getByText('Loading documents')).toBeTruthy();
  expect(await screen.findByText('Failed to initialize')).toBeTruthy();
  expect(screen.queryByText('Loading documents')).toBeNull();
});

it('translates every entity type in the filter and keeps the stored code as its value', async () => {
  Object.assign(german, {
    'documents.filters.entityOptions.allTypes': 'Alle Entitätstypen',
    'documents.entityTypes.client': 'Kunde',
    'documents.entityTypes.projectTask': 'Projektaufgabe',
    'documents.entityTypes.user': 'Benutzer',
  });
  vi.mocked(getAllUsersBasic).mockResolvedValueOnce([]);
  vi.mocked(getDocumentAssociationEntityTypes).mockResolvedValueOnce(['client', 'project_task']);
  vi.mocked(getDistinctEntityTypes).mockResolvedValueOnce(['client', 'user', 'custom_kind']);

  render(<DocumentsPage />);

  await waitFor(() => expect(filterProps).toHaveBeenLastCalledWith(expect.objectContaining({
    entityTypeOptions: [
      { value: 'all_entities', label: 'Alle Entitätstypen' },
      { value: 'client', label: 'Kunde' },
      { value: 'project_task', label: 'Projektaufgabe' },
      { value: 'user', label: 'Benutzer' },
      { value: 'custom_kind', label: 'Custom kind' },
    ],
  })));
});
