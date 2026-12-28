// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import StripeCustomerImport from '../../../components/settings/billing/StripeCustomerImport';
import { proposeCustomerMatches } from '../../../lib/payments/stripeImportClassifier';

const actions = vi.hoisted(() => ({ propose: vi.fn(), preview: vi.fn() }));
vi.mock('@ee/lib/actions/stripe-import-actions', () => ({
  proposeStripeImportMatchesAction: actions.propose,
  previewStripeImportAction: actions.preview,
  executeStripeImportAction: vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));

it('writes only provider and database identifiers into assisted import CSV and replays them unchanged', async () => {
  const labels = ['=', '+', '-', '@', '\t', '\r'].map(prefix => `${prefix}Customer, "North"`);
  const customers = labels.map((name, index) => ({
    id: `cus_${index}`, name, email: `billing${index}@example.test`,
  })) as Parameters<typeof proposeCustomerMatches>[0]['customers'];
  const candidates = customers.map((customer, index) => ({
    clientId: `00000000-0000-4000-8000-00000000000${index}`,
    billingProfileId: `10000000-0000-4000-8000-00000000000${index}`,
    clientName: labels[index],
    profileName: labels[index],
    email: customer.email,
    mapped: false,
    clientActiveProfileCount: 1,
  }));
  const matches = proposeCustomerMatches({ customers, candidates });
  expect(matches.proposals).toHaveLength(labels.length);
  actions.propose.mockResolvedValue({ success: true, data: { ...matches, truncated: false } });
  actions.preview.mockResolvedValue({ success: true, data: { plan: { rows: [] }, digest: 'fixture' } });

  render(<StripeCustomerImport />);
  fireEvent.click(screen.getByRole('button', { name: 'Start import' }));
  fireEvent.click(screen.getByRole('button', { name: 'Match by email, then name' }));

  const expected = candidates.map((candidate, index) => ({
    client: candidate.clientId, profile: candidate.billingProfileId,
    customerId: customers[index].id, source: 'assisted',
  }));
  await waitFor(() => expect(actions.preview).toHaveBeenCalledWith({ rows: expected }));
  const csv = screen.getByRole<HTMLTextAreaElement>('textbox').value;
  expect(csv.split('\n')).toEqual([
    'client,billing_profile,customer_id',
    ...expected.map(({ client, profile, customerId }) => `${client},${profile},${customerId}`),
  ]);
});
