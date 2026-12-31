import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The lookup (data-sourced picker) field and the unsupported-type row draw their wording from
 * these keys in the portal, the submission views and the form builder. A locale that lacks one
 * shows the raw key to the reader, so every registered locale, including one added after the
 * field shipped, must carry all of them with real text.
 */

const repoRoot = path.resolve(process.cwd(), '..');
const registry = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'tools/i18n/locales.registry.json'), 'utf8'),
) as Record<string, { dir: string }>;

const REQUIRED_KEYS: Record<string, string[]> = {
  'client-portal/service-requests.json': [
    'detail.unsupportedField',
    'submissionDetail.lookupUnavailable',
  ],
  'msp/service-requests.json': [
    'editor.form.types.lookup',
    'editor.submissions.lookupUnavailable',
    'designer.palette.categories.data',
    'formBuilder.canvas.unsupportedField',
    'formBuilder.types.lookup.description',
    'formBuilder.inspector.lookup.title',
    'formBuilder.inspector.lookup.help',
    'formBuilder.inspector.lookup.entity',
    'formBuilder.inspector.lookup.entities.contact',
    'formBuilder.inspector.lookup.entities.user',
    'formBuilder.inspector.lookup.scope',
    'formBuilder.inspector.lookup.scopes.requester-client',
    'formBuilder.inspector.lookup.scopes.tenant',
    'formBuilder.inspector.unsupportedType',
  ],
};

function readKey(source: unknown, dotted: string): unknown {
  return dotted.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    source,
  );
}

const locales = ['en', ...Object.keys(registry).filter((locale) => locale !== 'en')];

describe('service request lookup field copy', () => {
  it.each(locales)('is present in the %s locale', (locale) => {
    const missing: string[] = [];
    for (const [namespace, keys] of Object.entries(REQUIRED_KEYS)) {
      const file = path.join(repoRoot, 'server/public/locales', locale, namespace);
      const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const key of keys) {
        const value = readKey(pack, key);
        if (typeof value !== 'string' || value.trim().length === 0) {
          missing.push(`${namespace}:${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('keeps the type placeholder in the unsupported-type warning of every locale', () => {
    for (const locale of locales) {
      const pack = JSON.parse(
        fs.readFileSync(path.join(repoRoot, 'server/public/locales', locale, 'msp/service-requests.json'), 'utf8'),
      );
      expect(readKey(pack, 'formBuilder.inspector.unsupportedType'), locale).toContain('{{type}}');
    }
  });
});
