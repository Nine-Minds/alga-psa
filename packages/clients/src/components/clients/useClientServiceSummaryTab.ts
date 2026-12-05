'use client';

import { useEffect, useState } from 'react';

export interface ClientServiceSummaryTabGate {
  visible: boolean;
  loading: boolean;
}

/**
 * Visibility gate for the client "Service summary" tab. Unlike the Audits
 * probe this one is per-client: the report names one client, so a
 * portfolio-restricted internal user must not see the tab on a client they may
 * not read. Any probe failure resolves hidden.
 *
 * The probe arrives as a callback because it belongs to @alga-psa/reporting,
 * which this package may not import — the same seam as the renderer.
 */
export function useClientServiceSummaryTab(
  clientId: string | undefined,
  probe?: (clientId: string) => Promise<boolean>,
): ClientServiceSummaryTabGate {
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(Boolean(probe && clientId));

  useEffect(() => {
    if (!probe || !clientId) {
      setVisible(false);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const allowed = await probe(clientId);
        if (!cancelled) setVisible(allowed === true);
      } catch {
        if (!cancelled) setVisible(false);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clientId, probe]);

  return { visible, loading };
}
