// @vitest-environment jsdom

import React, { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import de from '../../../../../../server/public/locales/de/msp/workflows.json';

const {
  blockNoteViewPropsSpy,
  blockTypeItemsSpy,
  insertInlineContentMock,
  focusMock,
  getTextCursorPositionMock,
} = vi.hoisted(() => ({
  blockNoteViewPropsSpy: vi.fn(),
  blockTypeItemsSpy: vi.fn(),
  insertInlineContentMock: vi.fn(),
  focusMock: vi.fn(),
  getTextCursorPositionMock: vi.fn(() => ({ block: { type: 'paragraph' } })),
}));

vi.mock('@blocknote/react', async () => {
  const React = await import('react');
  return {
    createReactInlineContentSpec: vi.fn((config) => ({ config })),
    useCreateBlockNote: vi.fn(() => ({
      document: [],
      schema: {},
      getTextCursorPosition: getTextCursorPositionMock,
      focus: focusMock,
      insertInlineContent: insertInlineContentMock,
      onChange: () => () => undefined,
    })),
    BlockNoteViewEditor: () => <div data-testid="blocknote-view-editor" />,
    FormattingToolbar: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    BlockTypeSelect: ({ items }: { items: Array<{ name: string; type: string }> }) => {
      blockTypeItemsSpy(items);
      return <button type="button">Block type</button>;
    },
    BasicTextStyleButton: ({ basicTextStyle }: { basicTextStyle: string }) => <button type="button">{basicTextStyle}</button>,
    CreateLinkButton: () => <button type="button">link</button>,
  };
});

vi.mock('@blocknote/mantine', () => ({
  BlockNoteView: ({ children, ...props }: any) => {
    blockNoteViewPropsSpy(props);
    return <div data-testid="blocknote-view-props">{children}</div>;
  },
}));

import {
  WorkflowComposeTextDocumentEditor,
  type WorkflowComposeTextDocumentEditorHandle,
} from '../WorkflowComposeTextDocumentEditor';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string) =>
    key.split('.').reduce<any>((node, part) => node?.[part], de) ?? key;
  return { useTranslation: () => ({ t }) };
});

describe('WorkflowComposeTextDocumentEditor', () => {
  it('names the block types from the translations and keeps their types and props', () => {
    render(<WorkflowComposeTextDocumentEditor value={{ version: 1, blocks: [] }} onChange={() => undefined} />);

    expect(blockTypeItemsSpy.mock.lastCall?.[0]).toMatchObject([
      { name: 'Absatz', type: 'paragraph' },
      { name: 'Überschrift 1', type: 'heading', props: { level: 1, isToggleable: false } },
      { name: 'Überschrift 2', type: 'heading', props: { level: 2, isToggleable: false } },
      { name: 'Überschrift 3', type: 'heading', props: { level: 3, isToggleable: false } },
      { name: 'Aufzählung', type: 'bulletListItem' },
      { name: 'Nummerierte Liste', type: 'numberedListItem' },
      { name: 'Blockzitat', type: 'quote' },
      { name: 'Codeblock', type: 'codeBlock' },
    ]);
  });

  it('T031/T033: inserts workflow reference chips through the editor ref and disables unsupported BlockNote affordances', () => {
    const ref = createRef<WorkflowComposeTextDocumentEditorHandle>();

    render(
      <WorkflowComposeTextDocumentEditor
        ref={ref}
        value={{ version: 1, blocks: [] }}
        onChange={() => undefined}
      />
    );

    expect(blockNoteViewPropsSpy).toHaveBeenCalledWith(expect.objectContaining({
      slashMenu: false,
      sideMenu: false,
      filePanel: false,
      tableHandles: false,
      formattingToolbar: false,
      renderEditor: false,
    }));

    expect(screen.getByRole('button', { name: 'Block type' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'bold' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'italic' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'code' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'link' })).toBeInTheDocument();
    expect(screen.getByTestId('blocknote-view-editor')).toBeInTheDocument();

    expect(ref.current?.insertReference({
      path: 'payload.ticket.id',
      label: 'id',
    })).toBe(true);

    expect(focusMock).toHaveBeenCalled();
    expect(insertInlineContentMock).toHaveBeenCalledWith([
      {
        type: 'workflowReference',
        props: {
          path: 'payload.ticket.id',
          label: 'id',
        },
      },
      ' ',
    ]);
    expect(screen.getByTestId('blocknote-view-props')).toBeInTheDocument();
  });
});
