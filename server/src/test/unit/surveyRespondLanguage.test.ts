/**
 * The public respond page speaks one language — the contact's.
 *
 * The page is addressed by a token, so its reader is the person the invitation
 * was sent to, not whoever is signed in on the device. Before this, the
 * server-rendered half followed the browser's Accept-Language (the title, the
 * "Survey unavailable" card, the score labels the page re-words, the refusals
 * the submit action returns) while the client half had no `I18nProvider` at all
 * and therefore rendered every call's English `defaultValue` — a French label
 * inside an English sentence on the card's headline surface.
 *
 * Two halves of the fix are asserted here: the route locale resolver (which is
 * what makes every server-side `getServerTranslation()` on this path, the
 * submit action's included, resolve the recipient's language), and the page's
 * own wiring. The latter is read from the source because neither level can see
 * it: vitest has one module registry, so a unit test would always find the
 * resolver registered, and an unauthenticated request renders the same language
 * either way unless the invitation's language disagrees with the browser's.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Resolver = (match: RegExpMatchArray) => Promise<string | null | undefined>;
const registrations: Array<{ pattern: RegExp; resolve: Resolver }> = [];

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  registerRouteLocaleResolver: (pattern: RegExp, resolve: Resolver) => {
    registrations.push({ pattern, resolve });
  },
}));

const request = {
  invitation: null as { recipientLocale: string } | null,
};

vi.mock('@/lib/surveys/surveyRespondRequest', () => ({
  resolveSurveyRespondRequest: async () => ({
    invitation: request.invitation,
    error: request.invitation ? null : new Error('Survey token has expired.'),
  }),
}));

import { SURVEY_RESPOND_NAMESPACES, SURVEY_RESPOND_PAGE_PATTERN } from '@/lib/surveys/surveyRespondPaths';
import { registerSurveyRespondRouteLocale } from '@/lib/surveys/surveyRespondRouteLocale';

const repoRoot = path.resolve(process.cwd(), '..');
const read = (relativePath: string): string =>
  fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

const RESPOND_PAGE = 'server/src/app/surveys/respond/[token]/page.tsx';
const ROOT_LAYOUT = 'server/src/app/layout.tsx';

describe('the respond route pattern', () => {
  it('matches a token URL and hands back the token', () => {
    const match = '/surveys/respond/EH1rOVbP0dEiEZ1WrDk1t-jGH5V3bPoZ7eeVnqGqWxQ'.match(
      SURVEY_RESPOND_PAGE_PATTERN
    );
    expect(match?.[1]).toBe('EH1rOVbP0dEiEZ1WrDk1t-jGH5V3bPoZ7eeVnqGqWxQ');
  });

  it('matches nothing else under /surveys or /msp', () => {
    for (const pathname of [
      '/surveys/respond',
      '/surveys/respond/short',
      '/surveys/respond/EH1rOVbP0dEiEZ1WrDk1t-jGH5V3bPoZ7eeVnqGqWxQ/thanks',
      '/msp/surveys/settings',
    ]) {
      expect(pathname.match(SURVEY_RESPOND_PAGE_PATTERN), pathname).toBeNull();
    }
  });
});

describe('the respond route locale resolver', () => {
  beforeEach(() => {
    registrations.length = 0;
  });

  it('answers with the language the invitation was written in', async () => {
    request.invitation = { recipientLocale: 'fr' };
    registerSurveyRespondRouteLocale();

    const registration = registrations.find(
      (entry) => entry.pattern.source === SURVEY_RESPOND_PAGE_PATTERN.source
    );
    expect(registration).toBeDefined();

    const match = '/surveys/respond/EH1rOVbP0dEiEZ1WrDk1t-jGH5V3bPoZ7eeVnqGqWxQ'.match(
      SURVEY_RESPOND_PAGE_PATTERN
    )!;
    expect(await registration!.resolve(match)).toBe('fr');
  });

  it('falls through for a token that no longer resolves', async () => {
    request.invitation = null;
    registerSurveyRespondRouteLocale();

    const registration = registrations.at(-1)!;
    const match = '/surveys/respond/EH1rOVbP0dEiEZ1WrDk1t-jGH5V3bPoZ7eeVnqGqWxQ'.match(
      SURVEY_RESPOND_PAGE_PATTERN
    )!;
    // Nobody's language to speak: the refusal card keeps the request's own.
    expect(await registration.resolve(match)).toBeNull();
  });
});

describe('the respond page', () => {
  const page = read(RESPOND_PAGE);

  it('mounts the provider in the recipient’s language on both branches', () => {
    // One provider per branch: the designed form and the pre-designer card.
    const providers = page.match(/<I18nProvider/g) ?? [];
    expect(providers).toHaveLength(2);
    expect(page).toContain('const locale = invitation.recipientLocale;');
    expect(page.match(/initialLocale=\{locale\}/g) ?? []).toHaveLength(2);
  });

  it('embeds the copy off disk so the form never flashes its English defaults', () => {
    expect(page).toContain('preloadLocaleResources(locale, SURVEY_RESPOND_NAMESPACES)');
    expect(page.match(/preloadedResources=\{resources\}/g) ?? []).toHaveLength(2);
    expect(SURVEY_RESPOND_NAMESPACES).toContain('msp/surveys');
  });

  it('re-words the stock score labels in that same language', () => {
    expect(page).toContain('ratingDefaultLabelForLocale(locale)');
  });

  it('shares one token resolve with its metadata and the root layout', () => {
    expect(page).toContain('resolveSurveyRespondRequest(token)');
    // generateMetadata resolves too, so the title is the reader's language.
    const metadata = page.slice(page.indexOf('export async function generateMetadata'));
    expect(metadata.slice(0, 600)).toContain('resolveSurveyRespondRequest(token)');
  });
});

describe('the root layout', () => {
  const layout = read(ROOT_LAYOUT);

  it('registers the respond route locale at module scope', () => {
    // Metadata for a nested route can resolve before the layout component body
    // runs, so the call has to happen at import time.
    const callIndex = layout.indexOf('registerSurveyRespondRouteLocale();');
    expect(callIndex).toBeGreaterThan(-1);
    const lineStart = layout.lastIndexOf('\n', callIndex) + 1;
    expect(layout.slice(lineStart, callIndex)).toBe('');
  });
});
