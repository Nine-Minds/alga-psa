/**
 * A provider's refusal to lose a submission is MSP-facing copy, so it has to arrive in the
 * reader's own language.
 *
 * The refusal travels as a code (`ServiceRequestSubmissionDeleteBlockedReasonCode`) plus the
 * provider's English prose. The editor maps the whole union to locale keys — a total Record,
 * so a new code breaks the build until it is mapped — and only falls back to the English
 * sentence when a locale file has no message for the key, which is what a German MSP would
 * then read on a German screen.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = resolve(__dirname, '../../../../..');
const localesDir = join(repo, 'server/public/locales');
const locales = readdirSync(localesDir).filter((dir) =>
  existsSync(join(localesDir, dir, 'msp/service-requests.json'))
);

const read = (rel: string) => readFileSync(join(repo, rel), 'utf8');

const EDITOR = 'server/src/app/msp/service-requests/ServiceRequestDefinitionEditorPage.tsx';
const CONTRACTS = 'server/src/lib/service-requests/providers/contracts.ts';
const KEY_PREFIX = 'editor.submissions.deleteBlockedReasons';

/** The union, as the contract declares it. */
function reasonCodes(): string[] {
  const source = read(CONTRACTS).replace(/\/\*[\s\S]*?\*\//g, '');
  const start = source.indexOf('export type ServiceRequestSubmissionDeleteBlockedReasonCode =');
  expect(start).toBeGreaterThanOrEqual(0);
  const union = source.slice(start, source.indexOf(';', start));
  return [...new Set([...union.matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]))];
}

/** The `CODE: 'localeKeySuffix'` pairs the editor translates with. */
function mappedKeys(): Map<string, string> {
  const source = read(EDITOR);
  const start = source.indexOf('const SUBMISSION_DELETE_BLOCKED_KEY_MAP');
  expect(start).toBeGreaterThanOrEqual(0);
  const body = source.slice(start, source.indexOf('};', start));
  return new Map(
    [...body.matchAll(/([A-Z_]+):\s*'([A-Za-z0-9_.]+)'/g)].map((match) => [match[1], match[2]])
  );
}

function lookup(json: unknown, key: string): unknown {
  return key.split('.').reduce<any>(
    (current, segment) => (current && typeof current === 'object' ? current[segment] : undefined),
    json
  );
}

const codes = reasonCodes();
const mapped = mappedKeys();

describe('service request delete refusals are translated', () => {
  it('reads the union off the contract', () => {
    expect(codes).toContain('LICENSE_ORDER_CHECKOUT_IN_FLIGHT');
    expect(codes).toContain('LICENSE_ORDER_LICENSE_ISSUED');
    expect(locales.length).toBeGreaterThanOrEqual(9);
  });

  it('maps every code the editor can be handed', () => {
    expect([...codes].sort().filter((code) => !mapped.has(code))).toEqual([]);
  });

  it('translates the refusal instead of toasting the server sentence', () => {
    const source = read(EDITOR);
    // The handler must go through the translating helper; `result.blockedReason` on its own
    // is the English the enterprise provider wrote.
    expect(source).toContain('translateSubmissionDeleteBlocked(result, t)');
    expect(source).not.toMatch(/toast\.error\(\s*result\.blockedReason/);
    expect(source).toContain(`t(\`${KEY_PREFIX}.\${mapped}\``);
  });

  for (const locale of locales) {
    it(`has every refusal message in ${locale}`, () => {
      const messages = JSON.parse(
        readFileSync(join(localesDir, locale, 'msp/service-requests.json'), 'utf8')
      );
      const missing = [...mapped.values()].filter((key) => {
        const value = lookup(messages, `${KEY_PREFIX}.${key}`);
        return typeof value !== 'string' || value.trim() === '';
      });
      expect(missing).toEqual([]);
    });
  }
});
