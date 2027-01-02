/**
 * @vitest-environment jsdom
 *
 * A refused pool create is returned, not thrown. The editor has to show it and
 * leave the form as the user filled it.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const actions = vi.hoisted(() => ({
  listBucketPoolsForLine: vi.fn(),
  createBucketPool: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/currency/useCurrencyFormat', () => ({
  useCurrencyFormat: () => ({ currencyCode: 'USD', symbol: () => '$' }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key);
  return { useOptionalI18n: () => undefined, useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/billing/actions/bucketPoolActions', () => ({
  ...actions,
  updateBucketPool: vi.fn(),
  addBucketPoolMember: vi.fn(),
  removeBucketPoolMember: vi.fn(),
  deleteBucketPool: vi.fn(),
  setBucketPoolAfterHoursRule: vi.fn(),
}));

vi.mock('../src/components/billing-dashboard/contracts/SellHourBlockNote', () => ({ SellHourBlockNote: () => null }));

import { BucketPoolEditor } from '../src/components/billing-dashboard/contracts/BucketPoolEditor';

describe('BucketPoolEditor refusals', () => {
  beforeEach(() => {
    actions.listBucketPoolsForLine.mockReset().mockResolvedValue([]);
    actions.createBucketPool.mockReset();
  });
  afterEach(() => cleanup());

  it.each([
    ['permission refusal', { permissionError: 'Permission denied: Cannot modify contract lines' }],
    ['business refusal', { actionError: 'Cannot add a bucket pool to a Prepaid Block line' }],
  ])('shows a %s on create and keeps the input', async (_name, refusal) => {
    actions.createBucketPool.mockResolvedValue(refusal);
    const onChanged = vi.fn();
    const { container } = render(
      <BucketPoolEditor
        contractLineId="line-1"
        lineServices={[{ service_id: 's1', service_name: 'Support' }]}
        allServices={[]}
        schedules={[]}
        onChanged={onChanged}
      />,
    );
    await screen.findByText(/No bucket pools on this line/);

    fireEvent.click(container.querySelector('#add-bucket-pool-button')!);
    const name = screen.getByPlaceholderText('e.g. Standard hours');
    fireEvent.change(name, { target: { value: 'Night cover' } });
    fireEvent.change(container.querySelector('select')!, { target: { value: 's1' } });
    fireEvent.click(container.querySelector('#create-pool-member-button')!);
    fireEvent.click(container.querySelector('#create-bucket-pool-submit')!);

    expect(await screen.findByText(Object.values(refusal)[0])).toBeInTheDocument();
    expect(name).toHaveValue('Night cover');
    expect(onChanged).not.toHaveBeenCalled();
    await waitFor(() => expect(actions.listBucketPoolsForLine).toHaveBeenCalledTimes(1));
  });

  it('shows why the pools could not be listed', async () => {
    actions.listBucketPoolsForLine.mockResolvedValue({ permissionError: 'Permission denied: Cannot read bucket pools' });
    render(<BucketPoolEditor contractLineId="line-1" lineServices={[]} allServices={[]} schedules={[]} />);
    expect(await screen.findByText('Permission denied: Cannot read bucket pools')).toBeInTheDocument();
  });
});
