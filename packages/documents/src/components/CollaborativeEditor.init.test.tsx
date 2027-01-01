/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { render, waitFor, screen } from '@testing-library/react';
import { CollaborativeEditor, type CollaborativeEditorHandle } from './CollaborativeEditor';
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror';
import { blockNoteJsonToProsemirrorJson } from '../lib/blockContentFormat';
import { getBlockContent, updateBlockContent } from '../actions/documentBlockContentActions';
import { EditorImage } from '../lib/editorImageExtension';
import { EditorImageUploadError } from '../lib/editorImageUpload';
import { Emoticon } from '@alga-psa/ui/editor';

const mockProvider = {
  awareness: {
    getStates: vi.fn(() => new Map()),
    setLocalStateField: vi.fn(),
  },
  on: vi.fn(),
  off: vi.fn(),
  setConfiguration: vi.fn(),
  connect: vi.fn(async () => undefined),
  destroy: vi.fn(),
  status: 'connected',
  synced: true,
  hasUnsyncedChanges: false,
};

const fragment = { length: 0 };
const mockYdoc = {
  getXmlFragment: vi.fn(() => fragment),
  destroy: vi.fn(),
};

const createYjsProvider = vi.fn(() => ({
  provider: mockProvider,
  ydoc: mockYdoc,
}));

let hasCreated = false;

const caretRenderRef = vi.hoisted(() => ({
  current: null as ((user: { name: string; color: string }) => HTMLElement) | null,
}));

const editorOptionsRef = vi.hoisted(() => ({
  current: null as any,
}));

const mockCollaboration = vi.hoisted(() => ({
  configure: vi.fn(() => ({})),
}));

const mockCollaborationCaret = vi.hoisted(() => ({
  configure: vi.fn((options: { render: (user: { name: string; color: string }) => HTMLElement }) => {
    caretRenderRef.current = options.render;
    return {};
  }),
}));

const insertContentMock = vi.hoisted(() => vi.fn());
const insertUploadedImagesMock = vi.hoisted(() => vi.fn(async () => undefined));
const toastErrorMock = vi.hoisted(() => vi.fn());

// Covered with a real editor in lib/syncedBodyTracker.test.ts; the editor here is a stub.
vi.mock('../lib/syncedBodyTracker', () => ({
  createSyncedBodyTracker: () => ({ hasUnsavedEdits: () => false, captureSyncedMatcher: () => () => false, destroy: vi.fn() }),
}));

vi.mock('react-hot-toast', () => ({
  toast: { error: toastErrorMock, success: vi.fn() },
}));

vi.mock('../lib/editorImageUpload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/editorImageUpload')>()),
  insertUploadedImages: insertUploadedImagesMock,
}));

vi.mock('@tiptap/react', () => ({
  useEditor: vi.fn((options) => {
    editorOptionsRef.current = options;
    if (!hasCreated && options?.onCreate) {
      hasCreated = true;
      options.onCreate();
    }
    return {
      schema: {},
      isDestroyed: false,
      commands: {
        insertContent: insertContentMock,
      },
    };
  }),
  EditorContent: () => null,
}));

vi.mock('@tiptap/extension-collaboration', () => ({
  default: mockCollaboration,
}));

vi.mock('@tiptap/extension-collaboration-caret', () => ({
  default: mockCollaborationCaret,
}));

vi.mock('y-prosemirror', () => ({
  prosemirrorJSONToYXmlFragment: vi.fn(),
}));

vi.mock('./EditorToolbar', () => ({
  EditorToolbar: () => <div data-testid="editor-toolbar" />,
}));

// The real nodes: stored content is checked against the schema they build.
vi.mock('@alga-psa/ui/editor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/editor')>()),
  createYjsProvider: (...args: any[]) => createYjsProvider(...args),
  EmojiSuggestionExtension: { configure: vi.fn(() => ({})) },
  EmojiSuggestionPopup: () => null,
  MentionSuggestionExtension: { configure: vi.fn(() => ({})) },
  MentionSuggestionPopup: () => null,
}));

vi.mock('@alga-psa/ui/components/AvatarIcon', () => ({
  default: () => <div data-testid="avatar" />,
}));

vi.mock('../actions/documentBlockContentActions', () => ({
  getBlockContent: vi.fn(),
  updateBlockContent: vi.fn(),
}));
vi.mock('../actions/collaborativeEditingActions', () => ({ getDocumentRoomToken: vi.fn(async () => ({ token: 'signed-token', expiresAt: Date.now() + 100_000 })) }));

describe('CollaborativeEditor initialization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasCreated = false;
    caretRenderRef.current = null;
    editorOptionsRef.current = null;
    mockYdoc.getXmlFragment.mockReturnValue(fragment);
  });

  it('loads ProseMirror JSON without conversion', async () => {
    const doc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }],
    };

    (getBlockContent as unknown as { mockResolvedValue: (value: unknown) => void }).mockResolvedValue({
      block_data: doc,
    });

    render(
      <CollaborativeEditor
        documentId="doc-1"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    await waitFor(() => {
      expect(prosemirrorJSONToYXmlFragment).toHaveBeenCalled();
    });

    expect(prosemirrorJSONToYXmlFragment).toHaveBeenCalledWith({}, doc, fragment);
    expect(updateBlockContent).not.toHaveBeenCalled();
  });

  it('loads BlockNote JSON after conversion', async () => {
    const blocknote = [
      {
        type: 'paragraph',
        props: { textAlignment: 'left' },
        content: [{ type: 'text', text: 'Legacy', styles: {} }],
      },
    ];

    const converted = blockNoteJsonToProsemirrorJson(blocknote);

    (getBlockContent as unknown as { mockResolvedValue: (value: unknown) => void }).mockResolvedValue({
      block_data: blocknote,
    });

    render(
      <CollaborativeEditor
        documentId="doc-2"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    await waitFor(() => {
      expect(prosemirrorJSONToYXmlFragment).toHaveBeenCalled();
    });

    expect(prosemirrorJSONToYXmlFragment).toHaveBeenCalledWith({}, converted, fragment);
    expect(updateBlockContent).toHaveBeenCalledWith('doc-2', {
      block_data: JSON.stringify(converted),
      user_id: 'user-1',
    });
  });

  it('keeps images when first opening a BlockNote document', async () => {
    const blocknote = [
      {
        type: 'paragraph',
        props: {},
        content: [{ type: 'text', text: 'Before the screenshot', styles: {} }],
      },
      {
        type: 'image',
        props: {
          url: '/api/documents/view/file-1',
          caption: 'Spooler dialog',
          previewWidth: 480,
        },
      },
    ];

    const converted = blockNoteJsonToProsemirrorJson(blocknote);

    (getBlockContent as unknown as { mockResolvedValue: (value: unknown) => void }).mockResolvedValue({
      block_data: blocknote,
    });

    render(
      <CollaborativeEditor
        documentId="doc-image"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    await waitFor(() => {
      expect(prosemirrorJSONToYXmlFragment).toHaveBeenCalled();
    });

    const seeded = (prosemirrorJSONToYXmlFragment as unknown as { mock: { calls: any[][] } }).mock
      .calls[0][1];
    expect(seeded.content).toContainEqual({
      type: 'image',
      attrs: {
        src: '/api/documents/view/file-1',
        alt: 'Spooler dialog',
        title: 'Spooler dialog',
        width: 480,
      },
    });

    // The first open rewrites block_data to the converted document — it must
    // not be the moment the picture is destroyed.
    expect(updateBlockContent).toHaveBeenCalledWith('doc-image', {
      block_data: JSON.stringify(converted),
      user_id: 'user-1',
    });
    const persisted = (updateBlockContent as unknown as { mock: { calls: any[][] } }).mock
      .calls[0][1].block_data;
    expect(persisted).toContain('"type":"image"');
    expect(persisted).toContain('/api/documents/view/file-1');
  });

  it('registers an image node so pasted and imported pictures survive', () => {
    render(
      <CollaborativeEditor
        documentId="doc-image-ext"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    const extensions = editorOptionsRef.current?.extensions ?? [];
    expect(extensions).toContain(EditorImage);
  });

  it('reopens content saved as ProseMirror JSON string', async () => {
    const saved = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Round trip' }] }],
    };

    (getBlockContent as unknown as { mockResolvedValue: (value: unknown) => void }).mockResolvedValue({
      block_data: JSON.stringify(saved),
    });

    render(
      <CollaborativeEditor
        documentId="doc-rt"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    await waitFor(() => {
      expect(prosemirrorJSONToYXmlFragment).toHaveBeenCalledWith({}, saved, fragment);
    });
  });

  describe('stored content that cannot be loaded in full', () => {
    const text = { type: 'paragraph', content: [{ type: 'text', text: 'Kept text' }] };
    const degraded = { type: 'doc', content: [text, { type: 'callout', content: [text] }] };
    const blockNote = [{ type: 'paragraph', content: [{ type: 'text', text: 'Old', styles: {} }] }];
    const unreadable = { version: 9, content: [{ kind: 'p', text: 'Rescued' }] };

    const mount = (initialContent?: unknown) => {
      const editorRef = { current: null as CollaborativeEditorHandle | null };
      render(
        <CollaborativeEditor
          documentId="doc-lossy"
          tenantId="tenant-1"
          userId="user-1"
          userName="User One"
          editorRef={editorRef}
          initialContent={initialContent}
        />
      );
      return editorRef;
    };

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => {
      vi.mocked(console.error).mockRestore();
    });

    const expectNothingWritten = (editorRef: { current: CollaborativeEditorHandle | null }) => {
      expect(prosemirrorJSONToYXmlFragment).not.toHaveBeenCalled();
      expect(updateBlockContent).not.toHaveBeenCalled();
      expect(screen.queryByTestId('editor-toolbar')).toBeNull();
      expect(editorRef.current!.loadedCleanly()).toBe(false);
      expect(editorRef.current!.getJSON()).toBeNull();
    };

    it.each([
      ['degraded', degraded],
      ['unreadable', unreadable],
    ])('%s, handed in: says so, and neither seeds the room nor offers an editor', async (_name, stored) => {
      const editorRef = mount(stored);
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expectNothingWritten(editorRef);
      expect(getBlockContent).not.toHaveBeenCalled();
    });

    it.each([
      ['degraded', degraded],
      ['unreadable', unreadable],
    ])('%s, fetched: says so, and neither seeds the room nor offers an editor', async (_name, stored) => {
      vi.mocked(getBlockContent).mockResolvedValue({ block_data: stored } as any);
      const editorRef = mount();
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expectNothingWritten(editorRef);
    });

    it('treats a refused read the same way', async () => {
      vi.mocked(getBlockContent).mockResolvedValue({ permissionError: 'Permission denied' } as any);
      const editorRef = mount();
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expectNothingWritten(editorRef);
    });

    it('still opens content that only needs converting', async () => {
      const editorRef = mount(blockNote);
      await waitFor(() => expect(prosemirrorJSONToYXmlFragment).toHaveBeenCalled());
      expect(screen.queryByRole('alert')).toBeNull();
      expect(editorRef.current!.loadedCleanly()).toBe(true);
    });
  });

  it('T024: shows connected users in the lifted presence bar', async () => {
    mockProvider.awareness.getStates.mockReturnValue(new Map([
      [1, { user: { id: 'user-1', name: 'User One', color: '#111111' } }],
      [2, { user: { id: 'user-2', name: 'User Two', color: '#222222' } }],
    ]));

    render(
      <CollaborativeEditor
        documentId="doc-3"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    await waitFor(() => {
      expect(screen.getByText('User One')).toBeInTheDocument();
      expect(screen.getByText('User Two')).toBeInTheDocument();
    });
  });

  it('renders the formatting toolbar inside the editor', async () => {
    render(
      <CollaborativeEditor
        documentId="doc-toolbar"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('editor-toolbar')).toBeInTheDocument();
    });
  });

  it('includes the Emoticon extension in the editor', () => {
    render(
      <CollaborativeEditor
        documentId="doc-emoji"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    const extensions = editorOptionsRef.current?.extensions ?? [];
    expect(extensions).toContain(Emoticon);
  });

  it('configures link auto-detection in the editor', () => {
    render(
      <CollaborativeEditor
        documentId="doc-link"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    const link = editorOptionsRef.current?.extensions.find((extension: any) => extension.name === 'link');
    expect(link?.options).toMatchObject({ openOnClick: false, autolink: true, linkOnPaste: true });
  });

  it('configures Yjs collaboration for real-time sync', () => {
    render(
      <CollaborativeEditor
        documentId="doc-4"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    expect(mockCollaboration.configure).toHaveBeenCalledWith(
      expect.objectContaining({ document: mockYdoc })
    );
  });

  it('renders collaboration caret labels for remote users', () => {
    render(
      <CollaborativeEditor
        documentId="doc-5"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );

    expect(mockCollaborationCaret.configure).toHaveBeenCalled();
    expect(caretRenderRef.current).toBeTypeOf('function');

    const caret = caretRenderRef.current?.({ name: 'User Two', color: '#123456' });
    const label = caret?.querySelector('.collaboration-caret__label');
    expect(label?.textContent).toBe('User Two');
    expect((label as HTMLElement | null)?.style.backgroundColor).toBe('rgb(18, 52, 86)');
  });
});

describe('CollaborativeEditor image paste and drop', () => {
  const imageFile = () => new File(['x'], 'shot.png', { type: 'image/png' });

  const clipboard = (files: File[], data: Record<string, string> = {}) => ({
    items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
    getData: (mime: string) => data[mime] ?? '',
  });

  const mount = () => {
    render(
      <CollaborativeEditor
        documentId="doc-paste"
        tenantId="tenant-1"
        userId="user-1"
        userName="User One"
      />
    );
    return editorOptionsRef.current.editorProps.handleDOMEvents;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    hasCreated = false;
    editorOptionsRef.current = null;
    mockYdoc.getXmlFragment.mockReturnValue(fragment);
  });

  it('routes a pasted screenshot into the upload path instead of the raw bitmap', () => {
    const handlers = mount();
    const file = imageFile();
    const preventDefault = vi.fn();

    const handled = handlers.paste({}, { preventDefault, clipboardData: clipboard([file]) });

    expect(handled).toBe(true);
    // Without preventDefault ProseMirror also inserts the clipboard bitmap, so
    // the author ends up with the picture twice.
    expect(preventDefault).toHaveBeenCalled();
    expect(insertUploadedImagesMock).toHaveBeenCalledWith(
      expect.anything(),
      [file],
      expect.objectContaining({ userId: 'user-1', onError: expect.any(Function) })
    );
  });

  it('reports an upload failure to the author instead of failing silently', () => {
    const handlers = mount();
    handlers.paste({}, { preventDefault: vi.fn(), clipboardData: clipboard([imageFile()]) });

    const { onError } = insertUploadedImagesMock.mock.calls[0][2] as {
      onError: (error: unknown) => void;
    };
    onError(new Error('Storage is full'));
    expect(toastErrorMock).toHaveBeenCalledWith('Storage is full');

    // A phone screenshot routinely clears 10 MB, so that rejection needs its
    // own message rather than a generic "upload failed".
    onError(new EditorImageUploadError('tooLarge', 'Image is larger than the 10 MB upload limit'));
    expect(toastErrorMock).toHaveBeenLastCalledWith(
      expect.stringContaining('10 MB')
    );
  });

  it('uploads a dropped image at the drop position', () => {
    const handlers = mount();
    const file = imageFile();
    const preventDefault = vi.fn();
    const view = { posAtCoords: vi.fn(() => ({ pos: 42 })) };

    const handled = handlers.drop(view, {
      preventDefault,
      dataTransfer: { files: [file] },
      clientX: 10,
      clientY: 20,
    });

    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalled();
    expect(view.posAtCoords).toHaveBeenCalledWith({ left: 10, top: 20 });
    expect(insertUploadedImagesMock).toHaveBeenCalledWith(
      expect.anything(),
      [file],
      expect.objectContaining({ at: 42, onError: expect.any(Function) })
    );
  });

  it('ignores a drop with no image files', () => {
    const handlers = mount();
    const preventDefault = vi.fn();

    const handled = handlers.drop(
      { posAtCoords: vi.fn() },
      { preventDefault, dataTransfer: { files: [new File(['a'], 'notes.txt', { type: 'text/plain' })] } }
    );

    expect(handled).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(insertUploadedImagesMock).not.toHaveBeenCalled();
  });

  it('still converts a plain-text markdown paste', () => {
    const handlers = mount();

    const handled = handlers.paste({}, {
      preventDefault: vi.fn(),
      clipboardData: clipboard([], { 'text/plain': '# Title' }),
    });

    expect(handled).toBe(true);
    expect(insertUploadedImagesMock).not.toHaveBeenCalled();
    expect(insertContentMock).toHaveBeenCalledWith(
      expect.stringContaining('<h1>'),
      expect.anything()
    );
  });

  it('leaves a text/html paste to ProseMirror so <img> markup parses into nodes', () => {
    const handlers = mount();

    const handled = handlers.paste({}, {
      preventDefault: vi.fn(),
      clipboardData: clipboard([], {
        'text/plain': 'see shot',
        'text/html': '<p><img src="/api/documents/view/abc" alt="shot" /></p>',
      }),
    });

    expect(handled).toBe(false);
    expect(insertUploadedImagesMock).not.toHaveBeenCalled();
    expect(insertContentMock).not.toHaveBeenCalled();
  });
});
