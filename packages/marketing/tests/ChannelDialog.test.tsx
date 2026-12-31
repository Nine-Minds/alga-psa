// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMarketingChannel } from '../src/actions/channelActions';
import { ChannelDialog } from '../src/components/ChannelDialog';

vi.mock('../src/actions/channelActions', () => ({
  createMarketingChannel: vi.fn(),
  updateMarketingChannel: vi.fn(),
}));
afterEach(cleanup);

it('creates a channel only once while the action is pending', () => {
  vi.mocked(createMarketingChannel).mockReturnValueOnce(new Promise(() => {}));
  render(<ChannelDialog item={null} isOpen onClose={vi.fn()} onCompleted={vi.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'News' } });
  fireEvent.change(screen.getByText('blog', { selector: 'option' }).closest('select')!, { target: { value: 'blog' } });
  const form = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).form!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(createMarketingChannel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'News', platform: 'blog' }));
});
