'use client';

/**
 * Who is calling, when the number alone could not say (#alga-2026-0003510).
 *
 * The softphone link lands here for an unknown, ambiguous, anonymous or
 * malformed number. It is still only a read: picking somebody re-opens the
 * same link with that party, and nothing is written until the quick form is
 * saved.
 */

import React from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { Input } from '@alga-psa/ui/components/Input';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { buildQuickCallHref } from '@alga-psa/telephony/lib/quickCallRoute';
import type { IncomingCallCandidate } from '@alga-psa/telephony/types';
import { searchAppTypeaheadAction } from '@/lib/actions/searchActions';

const SEARCH_TYPES = ['contact', 'client'] as const;

interface Hit {
  type: 'contact' | 'client';
  id: string;
  title: string;
  subtitle?: string;
}

export function QuickCallPartyPicker({
  number,
  numberReason,
  callId,
  provider,
  direction,
  ringAt,
  candidates,
  ambiguous,
  restricted,
  knownContact,
}: {
  number: string | null;
  numberReason: 'ok' | 'missing' | 'anonymous' | 'malformed' | 'too_long';
  callId: string | null;
  provider: string | null;
  direction: 'inbound' | 'outbound';
  /** The call's ring time, carried on so the pick still claims *this* call. */
  ringAt?: string | null;
  candidates: IncomingCallCandidate[];
  ambiguous: boolean;
  restricted: boolean;
  /**
   * The caller, when they are known but their contact carries no client: only
   * the client is missing, so their name stays on the screen and is carried
   * through the pick instead of being asked for again.
   */
  knownContact?: { id: string; name: string } | null;
}) {
  const { t } = useTranslation('msp/core');
  const router = useRouter();
  const [query, setQuery] = React.useState('');
  const [hits, setHits] = React.useState<Hit[]>([]);
  const [searching, setSearching] = React.useState(false);

  const openFor = (party: { contactId?: string; clientId?: string }) => {
    router.push(
      buildQuickCallHref({
        number,
        callId,
        provider,
        direction,
        ringAt,
        // Picking the client for a caller who has none keeps the caller: they
        // were never in doubt, and asking for them again would lose them.
        contactId: party.contactId ?? knownContact?.id ?? null,
        clientId: party.clientId ?? null,
        // Picking the caller is the technician taking this call on, so the
        // screen they land on claims it — unlike merely opening the link.
        claim: true,
      }),
    );
  };

  const runSearch = async (next: string) => {
    setQuery(next);
    if (next.trim().length < 2) {
      setHits([]);
      return;
    }
    setSearching(true);
    try {
      const result = await searchAppTypeaheadAction({ query: next.trim(), types: [...SEARCH_TYPES] });
      setHits(
        result.results
          .filter((row): row is typeof row & { type: (typeof SEARCH_TYPES)[number] } =>
            (SEARCH_TYPES as readonly string[]).includes(row.type))
          .map((row) => ({ type: row.type, id: row.id, title: row.title, subtitle: row.subtitle })),
      );
    } catch {
      setHits([]);
    } finally {
      setSearching(false);
    }
  };

  const reasonMessage = () => {
    if (restricted) {
      return t('telephony.quickCall.restricted', {
        defaultValue: 'This number belongs to a client you do not have access to. Search for the right record or ask a colleague to take it.',
      });
    }
    if (knownContact) {
      return t('telephony.quickCall.contactWithoutClient', {
        defaultValue: '{{name}} is not linked to a client. Choose the client to log this call against.',
        name: knownContact.name,
      });
    }
    switch (numberReason) {
      case 'anonymous':
        return t('telephony.quickCall.anonymous', { defaultValue: 'The caller withheld their number.' });
      case 'missing':
        return t('telephony.quickCall.noNumber', { defaultValue: 'No number came through with this link.' });
      case 'malformed':
      case 'too_long':
        return t('telephony.quickCall.badNumber', {
          defaultValue: 'That number could not be read. Find the caller below.',
        });
      default:
        return ambiguous
          ? t('telephony.quickCall.ambiguous', {
              defaultValue: 'More than one record shares this number. Who is calling?',
            })
          : t('telephony.quickCall.unmatched', {
              defaultValue: 'We do not recognise this number. Find the caller below.',
            });
    }
  };

  return (
    <Card id="quick-call-party-picker" className="mx-auto mt-block w-full max-w-2xl p-card">
      <h1 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
        {t('telephony.quickCall.heading', { defaultValue: 'Log this call' })}
      </h1>
      {/* The number is shown back as text only, never as markup or a link. */}
      {number && (
        <p id="quick-call-picker-number" className="mt-title text-sm text-[rgb(var(--color-text-700))]">
          {number}
        </p>
      )}
      <p id="quick-call-picker-reason" className="mt-fact text-sm text-[rgb(var(--color-text-600))]">
        {reasonMessage()}
      </p>

      {candidates.length > 0 && (
        <ul id="quick-call-candidates" className="mt-block space-y-board-card">
          {candidates.map((candidate, index) => (
            <li key={`${candidate.contactId ?? candidate.clientId ?? index}`}>
              <Button
                id={`quick-call-candidate-${index}`}
                variant="outline"
                className="w-full justify-start"
                onClick={() =>
                  openFor({
                    contactId: candidate.contactId ?? undefined,
                    clientId: candidate.clientId ?? undefined,
                  })
                }
              >
                {[candidate.contactName, candidate.clientName].filter(Boolean).join(' · ')
                  || t('telephony.incomingCall.unnamedCandidate', { defaultValue: 'Unnamed record' })}
              </Button>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-field">
        <label htmlFor="quick-call-search" className="mb-label block text-sm font-medium">
          {t('telephony.quickCall.searchLabel', { defaultValue: 'Find a contact or client' })}
        </label>
        <Input
          id="quick-call-search"
          value={query}
          autoComplete="off"
          placeholder={t('telephony.quickCall.searchPlaceholder', { defaultValue: 'Name or client' })}
          onChange={(event) => void runSearch(event.target.value)}
        />
        <p id="quick-call-search-status" role="status" className="sr-only">
          {searching
            ? t('telephony.incomingCall.searching', { defaultValue: 'Searching' })
            : t('telephony.incomingCall.searchResultCount', {
                defaultValue: '{{count}} results',
                count: hits.length,
              })}
        </p>
        {hits.length > 0 && (
          <ul id="quick-call-search-results" className="mt-head space-y-board-card">
            {hits.map((hit) => (
              <li key={`${hit.type}-${hit.id}`}>
                <Button
                  id={`quick-call-hit-${hit.type}-${hit.id}`}
                  variant="outline"
                  className="w-full justify-start"
                  onClick={() =>
                    openFor(hit.type === 'contact' ? { contactId: hit.id } : { clientId: hit.id })
                  }
                >
                  <span className="truncate">
                    {hit.title}
                    {hit.subtitle ? ` · ${hit.subtitle}` : ''}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

export default QuickCallPartyPicker;
