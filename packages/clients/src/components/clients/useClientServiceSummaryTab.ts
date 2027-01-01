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
  const [resolvedFor, setResolvedFor] = useState<{ clientId: string; probe: typeof probe } | null>(null);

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
        if (!cancelled) {
          setVisible(allowed === true);
          setResolvedFor({ clientId, probe });
        }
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

  // A previous client's positive result must never show the tab for a new
  // client while that client's access probe is still pending.
  return { visible: visible && resolvedFor?.clientId === clientId && resolvedFor?.probe === probe, loading };
}
