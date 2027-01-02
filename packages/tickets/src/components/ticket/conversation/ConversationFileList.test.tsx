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

  it('names each refused file with its reason beside the ones that were stored', () => {
    render(<ConversationFileList id="message" files={[{ fileId: 'f1', fileName: 'quote.pdf', size: 10 }]}
      refused={[
        { name: 'parts & labour.bin', reason: 'too_large' },
        { name: 'extra.txt', reason: 'too_many' },
        { name: 'setup.exe', reason: 'type' },
        { name: 'returned.eml', reason: 'security' },
        { name: '', reason: 'invalid' },
      ]} />);
    expect(screen.getByRole('alert').textContent).toContain('Files not accepted:');
    expect(screen.getAllByRole('listitem').slice(0, 5).map((item) => item.textContent)).toEqual([
      'parts & labour.bin: the file is too large.',
      'extra.txt: the reply had too many files.',
      'setup.exe: this file type is not allowed.',
      'returned.eml: could not be kept for security reasons.',
      'Unnamed file: the file name or type is not valid.',
    ]);
    expect(screen.getByRole('link').textContent).toContain('quote.pdf');
  });

  it('gives the refusal for a message with no other file', () => {
    render(<ConversationFileList id="message" files={[]} refused={[{ name: 'setup.exe', reason: 'type' }]} />);
    expect(screen.getByRole('alert').id).toBe('message-refused-files');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('keeps refused files apart from unsaved ones, which can be sent again', () => {
    render(<ConversationFileList id="message" files={[]} missing={['photo.png', '']}
      refused={[{ name: 'setup.exe', reason: 'type' }]} />);
    const [unsaved, refused] = screen.getAllByRole('alert');
    expect(unsaved.textContent).toBe('Not saved: photo.png, Unnamed file. Ask the sender to send it again.');
    expect(refused.textContent).toContain('setup.exe');
    expect(refused.textContent).not.toMatch(/send it again/i);
  });

  it('shows no notice, and nothing at all, when nothing is missing or refused', () => {
    const { container, rerender } = render(<ConversationFileList id="message" files={[]} missing={[]} refused={[]} />);
    expect(container.innerHTML).toBe('');
    rerender(<ConversationFileList id="message" files={[{ fileId: 'f1', fileName: 'quote.pdf', size: 10 }]} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
