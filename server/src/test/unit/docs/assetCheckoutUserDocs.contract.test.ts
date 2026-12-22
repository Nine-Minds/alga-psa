import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * T038: the asset-checkout user guides exist, link to each other, and every
 * screenshot they embed resolves to a real, non-trivial image file.
 */
const repoRoot = path.resolve(__dirname, '../../../../..');
const docsDir = path.join(repoRoot, 'docs/features/asset-checkout');

const PAGES = [
  'README.md',
  'checkouts.md',
  'acceptance.md',
  'licenses.md',
  'stock-pools.md',
  'portal-equipment.md',
  'snipe-it-import.md',
];

const LINK = /!?\[[^\]]*\]\(([^)\s]+)\)/g;

function linksIn(file: string): Array<{ target: string; isImage: boolean }> {
  const text = fs.readFileSync(path.join(docsDir, file), 'utf8');
  return [...text.matchAll(LINK)].map((m) => ({ target: m[1], isImage: m[0].startsWith('!') }));
}

describe('asset checkout user docs (T038)', () => {
  it.each(PAGES)('%s exists and is not empty', (page) => {
    const full = path.join(docsDir, page);
    expect(fs.existsSync(full)).toBe(true);
    expect(fs.readFileSync(full, 'utf8').trim().length).toBeGreaterThan(500);
  });

  it('the overview links to every guide', () => {
    const targets = linksIn('README.md').map((l) => l.target.replace(/^\.\//, '').split('#')[0]);
    for (const page of PAGES.filter((p) => p !== 'README.md')) {
      expect(targets).toContain(page);
    }
  });

  it.each(PAGES)('%s: every relative link and image resolves', (page) => {
    for (const { target, isImage } of linksIn(page)) {
      if (/^[a-z]+:/i.test(target) || target.startsWith('#')) continue;
      const [file, anchor] = target.split('#');
      const resolved = path.resolve(docsDir, file);
      expect(fs.existsSync(resolved), `${page} links to missing ${target}`).toBe(true);
      if (isImage) {
        expect(fs.statSync(resolved).size, `${target} looks empty`).toBeGreaterThan(2000);
        expect(resolved.endsWith('.png'), `${target} is not a PNG`).toBe(true);
      }
      if (anchor && resolved.endsWith('.md')) {
        const slugs = [...fs.readFileSync(resolved, 'utf8').matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) =>
          m[1]
            .toLowerCase()
            .replace(/[^a-z0-9\s-]/g, '')
            .trim()
            .replace(/\s+/g, '-'),
        );
        expect(slugs, `${page} links to missing anchor ${target}`).toContain(anchor);
      }
    }
  });

  it('each guide that documents a screen embeds at least one screenshot', () => {
    // The overview is an index; every other page documents screens.
    for (const page of PAGES.filter((p) => p !== 'README.md')) {
      expect(linksIn(page).some((l) => l.isImage), `${page} has no screenshots`).toBe(true);
    }
  });

  it('every image in the folder is used by a guide', () => {
    const used = new Set(
      PAGES.flatMap((p) => linksIn(p).filter((l) => l.isImage).map((l) => path.basename(l.target))),
    );
    const onDisk = fs.readdirSync(path.join(docsDir, 'images'));
    expect(onDisk.filter((f) => !used.has(f))).toEqual([]);
  });
});
