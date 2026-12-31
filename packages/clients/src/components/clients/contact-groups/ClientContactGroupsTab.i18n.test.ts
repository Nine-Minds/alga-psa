import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const localeRoot = path.resolve(__dirname, '../../../../../../server/public/locales');
const sources = fs.readdirSync(__dirname)
  .filter((file) => file.endsWith('.tsx') && !file.includes('.test.'))
  .map((file) => ({ file, source: fs.readFileSync(path.join(__dirname, file), 'utf8') }));

const lookup = (tree: any, key: string) => key.split('.').reduce((node, part) => node?.[part], tree);

describe('contact groups view: strings and ids', () => {
  it('has every string it uses in every locale', () => {
    const keys = [...new Set(sources.flatMap(({ source }) => [...source.matchAll(/\bt\('([^']+)'/g)].map((match) => match[1])))];
    expect(keys.length).toBeGreaterThan(50);
    for (const locale of fs.readdirSync(localeRoot)) {
      const tree = JSON.parse(fs.readFileSync(path.join(localeRoot, locale, 'msp/clients.json'), 'utf8'));
      const common = JSON.parse(fs.readFileSync(path.join(localeRoot, locale, 'common.json'), 'utf8'));
      const missing = keys.filter((key) => {
        const shared = key.startsWith('common:');
        const namespace = shared ? common : tree;
        const path = shared ? key.slice('common:'.length) : key;
        return typeof lookup(namespace, path) !== 'string' &&
          !['one', 'few', 'many', 'other'].every((form) => typeof lookup(namespace, `${path}_${form}`) === 'string');
      });
      expect(missing, locale).toEqual([]);
    }
  });

  it('gives every interactive element a kebab-case id with a contact group prefix', () => {
    const interactive = /<(Button|Input|TextArea|Switch|Checkbox|RadioGroup|SearchableSelect|Dialog|ConfirmationDialog)\b([\s\S]*?)(?:\/>|>\n)/g;
    let checked = 0;
    for (const { file, source } of sources) {
      for (const [element, , attributes] of source.matchAll(interactive)) {
        const id = attributes.match(/\bid=(?:"([^"]+)"|\{`([^`]+)`\})/);
        const literal = (id?.[1] ?? id?.[2])?.replace(/\$\{[^}]+\}/g, 'x');
        expect(literal, `${file}: ${element}`).toMatch(/^client-(contact-groups|default-contact-group)(-[a-z0-9]+)+$/);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(15);
  });
});
