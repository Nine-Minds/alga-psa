'use client';

import React from 'react';
import { getDefaultBillingSettings } from '../../../actions/billingSettingsActions';
import type { BillingSettings } from '../../../actions/billingSettingsActions';

export type DefaultBillingSettingsResult = Awaited<ReturnType<typeof getDefaultBillingSettings>>;

interface DefaultBillingSettingsShare {
  /**
   * The tab's one read of the tenant billing settings. Resolves — or rejects —
   * exactly as the action does, so every card keeps the load and error handling
   * it had when it made the call itself.
   */
  load: () => Promise<DefaultBillingSettingsResult>;
  /**
   * What a card just saved, folded into the shared snapshot so the next card to
   * read it does not see the value it replaced. Deliberately not a signal for
   * the cards already on screen to re-read: each card used to load once, on
   * mount, and a re-read would throw away a neighbour's half-typed edit.
   */
  applySaved: (patch: Partial<BillingSettings>) => void;
}

const DefaultBillingSettingsContext = React.createContext<DefaultBillingSettingsShare | null>(null);

function isSettingsFailure(result: DefaultBillingSettingsResult): boolean {
  return Boolean(
    result &&
    typeof result === 'object' &&
    ('actionError' in result || 'permissionError' in result)
  );
}

/**
 * One read of the tenant billing settings for the whole Billing → General tab.
 *
 * Eight cards sit on that tab and each one used to load the same row for itself.
 * Next runs a page's server actions strictly one at a time and every call pays
 * 65–140 ms of auth, session and tenant context before it reads anything, so
 * opening the tab spent its first couple of seconds fetching one row eight
 * times over. The cards keep their own saves and their own error handling; only
 * the read is shared.
 */
export const DefaultBillingSettingsProvider = ({ children }: { children: React.ReactNode }): React.JSX.Element => {
  const snapshotRef = React.useRef<Promise<DefaultBillingSettingsResult> | null>(null);

  const remember = React.useCallback((pending: Promise<DefaultBillingSettingsResult>) => {
    snapshotRef.current = pending;
    // A rejection is delivered to every card reading this snapshot, which each
    // handles as it did when it made the call itself. It is dropped from the
    // cache, though: a read that failed once (a dropped connection, a restart)
    // must not be the answer the rest of the tab lives with, so the next card
    // to ask tries again. Catching here also keeps a tab with no reader from
    // raising an unhandled rejection.
    void pending.catch(() => {
      if (snapshotRef.current === pending) snapshotRef.current = null;
    });
    return pending;
  }, []);

  const load = React.useCallback(() => (
    snapshotRef.current ?? remember(getDefaultBillingSettings())
  ), [remember]);

  const applySaved = React.useCallback((patch: Partial<BillingSettings>) => {
    const current = snapshotRef.current;
    // Nothing read yet (or the read failed): there is no snapshot to correct,
    // and inventing one from a patch would hand the next card a settings object
    // with only the saved keys in it.
    if (!current) return;
    remember(current.then((result) => (
      isSettingsFailure(result) ? result : { ...(result as BillingSettings), ...patch }
    )));
  }, [remember]);

  const share = React.useMemo<DefaultBillingSettingsShare>(
    () => ({ load, applySaved }),
    [load, applySaved]
  );

  return (
    <DefaultBillingSettingsContext value={share}>
      {children}
    </DefaultBillingSettingsContext>
  );
};

const STANDALONE: DefaultBillingSettingsShare = {
  load: () => getDefaultBillingSettings(),
  applySaved: () => undefined,
};

/**
 * The shared read, when a card is rendered inside the provider. Without one
 * (another screen, a test rendering the card on its own) the card loads the
 * settings itself, exactly as it always has.
 */
export function useDefaultBillingSettings(): DefaultBillingSettingsShare {
  return React.useContext(DefaultBillingSettingsContext) ?? STANDALONE;
}
