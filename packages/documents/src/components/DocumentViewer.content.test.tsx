/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { DocumentViewer } from './DocumentViewer';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  translate: (_ns: string, _key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? '',
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const around = (...content: unknown[]) => ({
  type: 'doc',
  content: [paragraph('Before'), ...content, paragraph('After')],
});

const expectSurroundingText = (container: HTMLElement) => {
  expect(container.textContent).toContain('Before');
  expect(container.textContent).toContain('After');
};

describe('DocumentViewer content', () => {
  afterEach(cleanup);

  it('shows a table', async () => {
    const cell = (type: string, text: string) => ({ type, content: [paragraph(text)] });
    const { container } = render(<DocumentViewer content={around({
      type: 'table',
      content: [
        { type: 'tableRow', content: [cell('tableHeader', 'Port')] },
        { type: 'tableRow', content: [cell('tableCell', '443')] },
      ],
    })} />);

    await waitFor(() => expect(container.querySelector('table')).not.toBeNull());
    expect(container.querySelector('th')?.textContent).toBe('Port');
    expect(container.querySelector('td')?.textContent).toBe('443');
    expectSurroundingText(container);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a mention and emoji characters', async () => {
    const { container } = render(<DocumentViewer content={around({
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Ask 🙂 ' },
        { type: 'mention', attrs: { userId: 'user-1', username: '', displayName: 'Alice Liddell' } },
      ],
    })} />);

    await waitFor(() => expect(container.textContent).toContain('@Alice Liddell'));
    expect(container.textContent).toContain('🙂');
    expectSurroundingText(container);
  });

  it('shows an AI response block', async () => {
    const { container } = render(
      <DocumentViewer content={around({ type: 'aiResponseBlock', content: [paragraph('Restart the spooler')] })} />
    );
    await waitFor(() => expect(container.textContent).toContain('Restart the spooler'));
    expectSurroundingText(container);
  });

  it('shows raw markdown as formatted text and legacy node names as lists', async () => {
    const markdown = render(
      <DocumentViewer content={{ type: 'doc', content: [paragraph('# Runbook'), paragraph('Use **care**')] }} />
    );
    await waitFor(() => expect(markdown.container.querySelector('h1')?.textContent).toBe('Runbook'));
    expect(markdown.container.querySelector('strong')?.textContent).toBe('care');

    const legacy = render(<DocumentViewer content={around({
      type: 'bullet_list',
      content: [{ type: 'list_item', content: [paragraph('Step one')] }],
    })} />);
    await waitFor(() => expect(legacy.container.querySelector('li')?.textContent).toBe('Step one'));
  });

  it('shows BlockNote content', async () => {
    const { container } = render(<DocumentViewer content={[
      { type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Legacy heading', styles: {} }] },
      { type: 'paragraph', props: {}, content: [{ type: 'text', text: '', styles: {} }] },
    ]} />);
    await waitFor(() => expect(container.querySelector('h2')?.textContent).toBe('Legacy heading'));
  });

  it('says so when an element is not supported and still shows the rest', async () => {
    const { container } = render(
      <DocumentViewer content={around({ type: 'hologram', content: [paragraph('Projected text')] })} />
    );
    await waitFor(() => expect(container.textContent).toContain('Projected text'));
    expectSurroundingText(container);
    expect(screen.getByRole('alert').textContent).toContain('Some parts of this document cannot be displayed');
  });

  it('says so, with the text it found, when the data is no document', () => {
    const { container } = render(<DocumentViewer content={{ blob: true, content: [{ text: 'Rescued text' }] }} />);
    expect(screen.getByRole('alert').textContent).toContain('This document cannot be displayed');
    expect(container.textContent).toContain('Rescued text');
  });

  it('says a document is empty instead of showing nothing', () => {
    render(<DocumentViewer content={null} />);
    expect(screen.getByText('This document is empty.')).toBeInTheDocument();
  });

  it('is read-only', async () => {
    const { container } = render(<DocumentViewer content={around()} />);
    await waitFor(() => expect(container.querySelector('.ProseMirror')).not.toBeNull());
    expect(container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('false');
  });
});
