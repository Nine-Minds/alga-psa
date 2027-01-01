import type { Extensions } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import Underline from '@tiptap/extension-underline';
import { TableKit } from '@tiptap/extension-table';
import { AiResponseBlock, MentionNode } from '@alga-psa/ui/editor';
import { EditorImage } from './editorImageExtension';

interface DocumentContentExtensionOptions {
  /** Follow links on a plain click. For reading; an editor needs the click to place the caret. */
  linkOpenOnClick: boolean;
  /** Off for collaborative editing, where Yjs owns the history. */
  undoRedo?: boolean;
  tableResizable?: boolean;
}

/**
 * Every node and mark a stored document can contain, shared by the
 * collaborative editor, the fallback editor and the viewer. One unknown node
 * makes Tiptap drop the whole document, so a surface that lacks a node another
 * surface can write shows (or saves) a blank page. Add content nodes here;
 * editors append only behaviour (suggestions, collaboration, emoticons).
 */
export function createDocumentContentExtensions({
  linkOpenOnClick,
  undoRedo = true,
  tableResizable = false,
}: DocumentContentExtensionOptions): Extensions {
  return [
    // StarterKit bundles its own link and underline; ours carry the options.
    StarterKit.configure({ link: false, underline: false, ...(undoRedo ? {} : { undoRedo: false }) }),
    TableKit.configure({ table: { resizable: tableResizable } }),
    Link.configure({
      openOnClick: linkOpenOnClick,
      autolink: true,
      linkOnPaste: true,
      HTMLAttributes: {
        target: '_blank',
        rel: 'noopener noreferrer',
      },
    }),
    Underline,
    EditorImage,
    MentionNode,
    AiResponseBlock,
  ];
}
