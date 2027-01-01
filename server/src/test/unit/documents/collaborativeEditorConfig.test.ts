// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { createDocumentContentExtensions } from '../../../../../packages/documents/src/lib/documentContentExtensions';

const componentPath = (name: string) =>
  resolve(__dirname, `../../../../../packages/documents/src/components/${name}.tsx`);

describe('CollaborativeEditor configuration', () => {
  it('includes the Emoticon extension', () => {
    const contents = readFileSync(componentPath('CollaborativeEditor'), 'utf8');

    expect(contents).toContain('Emoticon');
  });

  it.each(['CollaborativeEditor', 'DocumentEditor', 'DocumentViewer'])(
    '%s takes its content nodes from the shared list',
    (name) => {
      const contents = readFileSync(componentPath(name), 'utf8');

      expect(contents).toContain('createDocumentContentExtensions(');
      expect(contents).not.toContain("from '@tiptap/starter-kit'");
    },
  );

  it('configures Link with autolink and safe target attributes', () => {
    const link = createDocumentContentExtensions({ linkOpenOnClick: false })
      .find((extension) => extension.name === 'link');

    expect(link?.options).toMatchObject({
      openOnClick: false,
      autolink: true,
      linkOnPaste: true,
      HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer' },
    });
  });
});
