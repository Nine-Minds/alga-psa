// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { IInteraction } from '@alga-psa/types';
import InteractionsFeed from './InteractionsFeed';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/clients/actions', () => ({
  getInteractionsForEntity: async () => [],
  getAllInteractionTypes: async () => [],
}));
vi.mock('@alga-psa/ui', () => ({ useDrawer: () => ({ openDrawer: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
  useFormatters: () => ({ formatDate: String }),
  useOptionalI18n: () => null,
}));
vi.mock('./QuickAddInteraction', () => ({ QuickAddInteraction: () => null }));
vi.mock('./InteractionDetails', () => ({ default: () => null }));

it('keeps titleless legacy interactions visible and searches the available fields', async () => {
  const interactions = [
    { interaction_id: '1', title: null, type_name: null },
    { interaction_id: '2', title: null, type_name: 'Call' },
    { interaction_id: '3', title: 'Review', type_name: null },
  ] as unknown as IInteraction[];
  render(<InteractionsFeed entityType="client" entityId="client-1" interactions={interactions} setInteractions={vi.fn()} />);

  const search = await screen.findByPlaceholderText('Search interactions');
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  fireEvent.change(search, { target: { value: 'CALL' } });
  expect(screen.getByRole('listitem').getAttribute('data-automation-id')).toBe('interactions-feed-interaction-2');
  fireEvent.change(search, { target: { value: 'review' } });
  expect(screen.getByRole('listitem')).toHaveTextContent('Review');
});
