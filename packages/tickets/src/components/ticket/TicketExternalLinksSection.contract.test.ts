// @vitest-environment node

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../..');

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function getPath(input: unknown, dottedPath: string): unknown {
  return dottedPath.split('.').reduce<unknown>((value, key) => {
    if (value === null || typeof value !== 'object') return undefined;
    return (value as Record<string, unknown>)[key];
  }, input);
}

describe('ticket external links UI contract', () => {
  it('T120: the section is mounted in both ticket layouts', () => {
    const entry = readRepoFile('packages/tickets/src/components/ticket/TicketDetails.tsx');
    const bento = readRepoFile('packages/tickets/src/components/ticket/bento/TicketBentoLayout.tsx');

    expect(entry).toContain('<TicketExternalLinksSection');
    expect(entry).toContain('initialLinks={externalLinks ?? undefined}');
    expect(bento).toContain('<TicketExternalLinksSection');
    expect(bento).toContain('initialLinks={props.externalLinks}');
  });

  it('T121: the add/edit dialog disables origin when one already exists', () => {
    const source = readRepoFile('packages/tickets/src/components/ticket/TicketExternalLinksSection.tsx');
    // The URL preview moved into the shared ExternalLinkFields; the section still gates save on it.
    const fields = readRepoFile('packages/tickets/src/components/ticket/ExternalLinkFields.tsx');

    expect(source).toContain("relationship === 'origin' && hasOtherOrigin");
    expect(source).toContain('link.link_id !== editingLink?.link_id');
    expect(source).toContain('originExistsHint');
    expect(fields).toContain('renderExternalLinkUrl');
    expect(source).toContain('resolveExternalLinkPreview');
    expect(source).toContain("<ExternalLinkFields");
    expect(source).toContain("externalLinks.errors.urlRequired");
  });

  it('the add/edit dialog explains the selected relationship and that links do not sync data', () => {
    const source = readRepoFile('packages/tickets/src/components/ticket/TicketExternalLinksSection.tsx');
    const en = JSON.parse(readRepoFile('server/public/locales/en/features/tickets.json'));

    expect(source).toContain('externalLinks.dialog.intro');
    expect(source).toContain('externalLinks.relationshipDescription.${relationship}');
    expect(source).toContain('relationshipDescription(form.relationship)');
    expect(Object.keys(en.externalLinks.relationshipDescription).sort()).toEqual(['mirror', 'origin', 'reference']);
    expect(en.externalLinks.dialog.intro).toBeTruthy();
  });

  it('T121b: client components import the server-action module directly, never the barrel', () => {
    // The barrel re-exports externalLinkErrors, which imports the persistence
    // module and @alga-psa/db. Importing it from a client component drags
    // server-only knex/fs/module into the browser bundle and breaks the ticket
    // page under Turbopack. Client components must import the 'use server'
    // module (or a type-only path) instead.
    const section = readRepoFile('packages/tickets/src/components/ticket/TicketExternalLinksSection.tsx');
    const bento = readRepoFile('packages/tickets/src/components/ticket/bento/TicketBentoLayout.tsx');

    expect(section).toContain("from '../../actions/externalLinks/externalLinkActions'");
    expect(section).not.toMatch(/from '\.\.\/\.\.\/actions\/externalLinks';/);
    expect(bento).not.toMatch(/from '\.\.\/\.\.\/\.\.\/actions\/externalLinks';/);
  });

  it('T122: link-out is opened safely in a new tab', () => {
    const source = readRepoFile('packages/tickets/src/components/ticket/TicketExternalLinksSection.tsx');
    const commentItem = readRepoFile('packages/tickets/src/components/ticket/CommentItem.tsx');

    expect(source).toContain('target="_blank"');
    expect(source).toContain('rel="noopener noreferrer"');
    expect(commentItem).toContain('externalLinks');
    expect(commentItem).toContain('target="_blank"');
  });

  it('T121c: origin badge and comment chips share the section-updated link state', () => {
    const details = readRepoFile('packages/tickets/src/components/ticket/TicketDetails.tsx');
    const bento = readRepoFile('packages/tickets/src/components/ticket/bento/TicketBentoLayout.tsx');
    const section = readRepoFile('packages/tickets/src/components/ticket/TicketExternalLinksSection.tsx');

    // TicketDetails owns the link state and feeds it to the origin memo.
    expect(details).toContain('const [externalLinks, setExternalLinks]');
    expect(details).toContain('for (const link of externalLinks ?? [])');
    expect(details).toContain('onLinksChanged={setExternalLinks}');
    expect(details).toContain('onExternalLinksChanged={setExternalLinks}');
    expect(bento).toContain('onLinksChanged={props.onExternalLinksChanged}');

    // The dialog also supports registry-approved text identities.
    expect(section).toContain('selectedSystem.allowTextIdentity && !form.url.trim()');
  });

  it('T123: links load through ticket bootstrap and comment links flow to the conversation', () => {
    const page = readRepoFile('server/src/app/msp/tickets/[id]/page.tsx');
    const details = readRepoFile('packages/tickets/src/components/ticket/TicketDetails.tsx');

    expect(page).toContain('getTicketExternalLinks(id)');
    expect(page).toContain('externalLinks');
    expect(details).toContain('externalLinksByCommentId');
    expect(details).toContain('externalLinksByCommentId={externalLinksByCommentId}');
  });

  it('T124: portal links use a minimal DTO loaded only after ticket authorization', () => {
    const portalActions = readRepoFile('packages/client-portal/src/actions/client-portal-actions/client-tickets.ts');
    const portalLinks = readRepoFile('packages/client-portal/src/lib/portalTicketExternalLinks.ts');
    expect(portalActions).toContain('ticket ? await loadPortalTicketExternalLinks');
    expect(portalLinks).toContain("entity_type: 'ticket', portal_visible: true");
    expect(portalLinks).toContain(".select('system', 'external_id', 'realm', 'url')");
    expect(portalLinks).not.toContain(".select('*')");
  });

  it('ships the portal-sharing copy in every locale', () => {
    const localeRoot = path.join(repoRoot, 'server/public/locales');
    const locales = fs.readdirSync(localeRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const keyPaths = [
      'externalLinks.actions.openRecord',
      'externalLinks.errors.invalidVisibility',
      'externalLinks.visibility.label',
      'externalLinks.visibility.internal',
      'externalLinks.visibility.shared',
      'externalLinks.visibility.help',
    ];

    for (const locale of locales) {
      const messages = JSON.parse(readRepoFile(`server/public/locales/${locale}/features/tickets.json`));
      for (const keyPath of keyPaths) {
        expect(getPath(messages, keyPath), `${locale}.${keyPath}`).toBeTruthy();
      }
    }
  });

  it('T125: the External systems settings tab is registered', () => {
    const settings = readRepoFile('server/src/components/settings/general/TicketingSettings.tsx');

    expect(settings).toContain("'external-systems'");
    expect(settings).toContain('ExternalSystemsSettings');
    expect(settings).toContain("ticketing.tabs.externalSystems");
  });
});
