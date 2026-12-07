'use client';

import { useEffect, useState } from 'react';
import { Handshake } from 'lucide-react';
import type { NavigationSection } from '@/config/menuConfig';
import { CO_MANAGED_ACCESS_CHANGED } from '@/components/co-managed/accessRefresh';
import { getCoManagedPurchaseDiscoveryAction } from '../../lib/actions/coManagedPurchaseDiscoveryActions';

/**
 * Navigation contribution for first-purchase discovery: the overview root only, and no permission
 * requirement (the commercial decision is the server's, and `co_management:read` is not granted just to
 * show a link). The archive row is deliberately absent; it keeps its own independent gate.
 */
export const CO_MANAGED_PURCHASE_MENU_GROUP: NavigationSection = {
  id: 'co-managed-purchase',
  title: '',
  items: [{ name: 'Co-managed IT', translationKey: 'nav.coManaged', icon: Handshake, href: '/msp/co-managed' }],
};

/**
 * Resolves the server's commercial decision and returns the contribution when open.
 * A re-read never drops an already visible link: it only moves on a definite answer, so refreshing
 * access after a purchase does not blink the entry out.
 *
 * `seed` is the shell's own read of the same action; it answers the first load. A missing or failed seed
 * asks the browser, and an access-changed event always asks again and supersedes a seed still pending.
 */
export function useCoManagedPurchaseNavigation(seed?: PromiseLike<boolean | null>): NavigationSection | null {
  const [eligible, setEligible] = useState(false);
  useEffect(() => {
    let mounted = true;
    let asked = false;
    const load = () => {
      asked = true;
      getCoManagedPurchaseDiscoveryAction().then(
        (answer) => { if (mounted && typeof answer === 'boolean') setEligible(answer); },
        () => undefined,
      );
    };
    if (seed) {
      void Promise.resolve(seed).then(
        (answer) => {
          if (!mounted || asked) return;
          if (typeof answer === 'boolean') setEligible(answer);
          else load();
        },
        () => { if (mounted && !asked) load(); },
      );
    } else {
      load();
    }
    window.addEventListener(CO_MANAGED_ACCESS_CHANGED, load);
    return () => { mounted = false; window.removeEventListener(CO_MANAGED_ACCESS_CHANGED, load); };
  }, [seed]);
  return eligible ? CO_MANAGED_PURCHASE_MENU_GROUP : null;
}
