// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Message, { type FunctionCallMeta } from './Message';

vi.mock('../feedback/Feedback', () => ({ default: () => null }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(cleanup);

describe('chat typefaces', () => {
  const call: FunctionCallMeta = {
    displayName: 'List tickets',
    method: 'GET',
    endpoint: 'GET /tickets',
    action: 'approve',
    status: 'success',
    timestamp: '2026-12-31T12:00:00Z',
    details: {
      notes: 'Please review these tickets.\nFollow up tomorrow.',
      filter: { open: true },
      exclusions: [],
    },
  };

  it.each([false, true])('separates endpoints and JSON from prose (bundled=%s)', (bundled) => {
    const summary = '2 searches/API calls';
    const meta = bundled
      ? { ...call, endpoint: summary, bundleItems: [call, { ...call, endpoint: 'GET /clients', details: undefined }] }
      : call;
    render(<Message role="function-call" content="" functionCallMeta={meta} />);

    if (bundled) expect(screen.getByText(summary)).not.toHaveClass('font-identifier');
    for (const endpoint of screen.getAllByText(call.endpoint)) {
      expect(endpoint).toHaveClass('font-identifier');
    }
    const notes = screen.getByText(/Please review these tickets/);
    expect(notes).toHaveClass('whitespace-pre-wrap');
    expect(notes).not.toHaveClass('font-code');
    expect(notes.textContent).toContain('\nFollow up tomorrow.');
    expect(screen.getByText(/"open": true/)).toHaveClass('font-code');
    expect(screen.getByText('[]')).toHaveClass('font-code');
  });

  it('marks inline and fenced Markdown code', () => {
    const { container } = render(<Message role="bot" content={'Use `id`\n\n```json\n{}\n```'} />);
    expect(screen.getByText('id')).toHaveClass('font-code');
    expect(container.querySelector('pre')).toHaveClass('font-code');
  });
});
