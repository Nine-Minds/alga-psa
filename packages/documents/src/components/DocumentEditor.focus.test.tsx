/**
 * @vitest-environment jsdom
 *
 * When the live connection is lost, this editor replaces the collaborative one
 * under the user's hands. Uses a real TipTap editor: whether the next keystroke
 * lands in the text depends on real DOM focus.
 */
import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { DocumentEditor } from './DocumentEditor';

vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('./EditorToolbar', () => ({ EditorToolbar: () => null }));
vi.mock('@alga-psa/ui/context', () => ({ useRegisterUnsavedChanges: vi.fn() }));
vi.mock('../actions/documentBlockContentActions', () => ({
  getBlockContent: vi.fn(async () => null),
  updateBlockContent: vi.fn(),
}));

const content = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one two' }] }],
};

async function mount(initialSelection?: { from: number; to: number } | null) {
  const editorRef: React.MutableRefObject<Editor | null> = { current: null };
  const onUnsavedChangesChange = vi.fn();
  const view = render(
    <DocumentEditor
      documentId="doc-1"
      userId="user-1"
      initialContent={content}
      initialSelection={initialSelection}
      editorRef={editorRef}
      onUnsavedChangesChange={onUnsavedChangesChange}
      hideSaveButton
    />
  );
  await waitFor(() => expect(view.container.querySelector('.ProseMirror')?.textContent).toBe('one two'));
  await act(async () => undefined);
  return { editor: editorRef.current!, dom: view.container.querySelector('.ProseMirror'), onUnsavedChangesChange };
}

describe('DocumentEditor initialSelection', () => {
  afterEach(() => {
    cleanup();
    document.body.replaceChildren();
  });

  it('takes the cursor over at the same place, without counting as an edit', async () => {
    const { editor, dom, onUnsavedChangesChange } = await mount({ from: 4, to: 4 });
    expect(document.activeElement).toBe(dom);
    expect(editor.state.selection.from).toBe(4);
    expect(onUnsavedChangesChange).not.toHaveBeenCalled();
  });

  it('does not take focus when no selection is passed', async () => {
    const { dom } = await mount(null);
    expect(document.activeElement).not.toBe(dom);
  });

  it('leaves focus alone when the user is in another field', async () => {
    const input = document.body.appendChild(document.createElement('input'));
    input.focus();
    await mount({ from: 4, to: 4 });
    expect(document.activeElement).toBe(input);
  });
});
