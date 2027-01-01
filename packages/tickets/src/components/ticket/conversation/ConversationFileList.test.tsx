import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConversationFileList } from './ConversationFileList';

const english = JSON.parse(readFileSync(
  resolve(__dirname, '../../../../../../server/public/locales/en/features/tickets.json'), 'utf8'));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) => String(key.split('.')
      .reduce((node, part) => node?.[part], english))
      .replace(/\{\{(\w+)\}\}/g, (_match, name) => String(values[name])),
  }),
}));

describe('ConversationFileList', () => {
  it('names the files that could not be saved beside the ones that were', () => {
    render(<ConversationFileList id="message" files={[{ fileId: 'f1', fileName: 'quote.pdf', size: 10 }]}
      missing={['parts & labour.csv', 'photo.png']} />);
    expect(screen.getByRole('alert').textContent)
      .toBe('Not saved: parts & labour.csv, photo.png. Ask the sender to send it again.');
    expect(screen.getByRole('link').textContent).toContain('quote.pdf');
  });

  it('gives the notice for a message with no stored file', () => {
    render(<ConversationFileList id="message" files={[]} missing={['quote.pdf']} />);
    expect(screen.getByRole('alert').textContent).toContain('quote.pdf');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows no notice, and nothing at all, when nothing is missing', () => {
    const { container, rerender } = render(<ConversationFileList id="message" files={[]} missing={[]} />);
    expect(container.innerHTML).toBe('');
    rerender(<ConversationFileList id="message" files={[{ fileId: 'f1', fileName: 'quote.pdf', size: 10 }]} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
