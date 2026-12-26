// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

import af from '../../../../../server/public/locales/af/msp/chat.json';
import de from '../../../../../server/public/locales/de/msp/chat.json';
import en from '../../../../../server/public/locales/en/msp/chat.json';
import es from '../../../../../server/public/locales/es/msp/chat.json';
import fr from '../../../../../server/public/locales/fr/msp/chat.json';
import it_ from '../../../../../server/public/locales/it/msp/chat.json';
import nl from '../../../../../server/public/locales/nl/msp/chat.json';
import pl from '../../../../../server/public/locales/pl/msp/chat.json';
import pt from '../../../../../server/public/locales/pt/msp/chat.json';
import sv from '../../../../../server/public/locales/sv/msp/chat.json';

vi.mock('../../lib/chat-actions/searchEntitiesForMention', () => ({ searchEntitiesForMention: vi.fn() }));

import { MENTION_QUERY_PATTERN, mentionTypeLabel } from '../../components/chat/ChatMentionPopup';

const TYPES = ['ticket', 'client', 'contact', 'project', 'asset', 'user'] as const;

describe('chat mention labels', () => {
  it.each(Object.entries({ af, de, en, es, fr, it: it_, nl, pl, pt, sv }))(
    'does not take a confirmed mention for a new query (%s)',
    (_locale, pack) => {
      const t = ((key: string) => key.split('.').reduce<any>((node, part) => node[part], pack)) as any;
      for (const type of TYPES) {
        expect(`See @${mentionTypeLabel(type, t)}: Acme`).not.toMatch(MENTION_QUERY_PATTERN);
      }
    },
  );

  it('still reads a query with spaces after the @', () => {
    expect('See @printer in hall'.match(MENTION_QUERY_PATTERN)?.[1]).toBe('printer in hall');
  });
});
