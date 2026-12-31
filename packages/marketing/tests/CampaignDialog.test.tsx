// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMarketingCampaign } from '../src/actions/campaignActions';
import { CampaignDialog } from '../src/components/CampaignDialog';

vi.mock('../src/actions/campaignActions', () => ({
  createMarketingCampaign: vi.fn(),
  updateMarketingCampaign: vi.fn(),
}));
afterEach(cleanup);

it('ignores a second form submission while creating a campaign', () => {
  vi.mocked(createMarketingCampaign).mockReturnValueOnce(new Promise(() => {}));
  render(<CampaignDialog item={null} isOpen onClose={vi.fn()} onCompleted={vi.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Winter outreach' } });
  const form = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).form!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(createMarketingCampaign).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'Winter outreach' }));
});
