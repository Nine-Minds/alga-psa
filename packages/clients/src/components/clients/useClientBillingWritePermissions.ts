'use client';

import { useEffect, useState } from 'react';
import { getClientBillingWritePermissions } from '../../lib/billingHelpers';

const denied = { canUpdateBilling: false, canCreateCycle: false, canUpdateClient: false, canCreateTaxRate: false };

export function useClientBillingWritePermissions(clientId: string) {
  const [loaded, setLoaded] = useState<{ clientId: string; permissions: typeof denied }>();
  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const result = await getClientBillingWritePermissions(clientId);
        if (active && result && 'canUpdateBilling' in result) setLoaded({ clientId, permissions: result });
      } catch {
        if (active) setLoaded({ clientId, permissions: denied });
      }
    }
    void load();
    return () => { active = false; };
  }, [clientId]);
  return loaded?.clientId === clientId ? loaded.permissions : denied;
}
