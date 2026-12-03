'use client';

import { useEffect, useState } from 'react';
import type { IContactGroup } from '@alga-psa/types';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { getContactGroupsByClient } from '../../actions/contact-actions/contactGroupActions';

/**
 * Active contact groups of a client, offered as billing-contact alternatives.
 * A load failure is surfaced through `error` and leaves the list empty; the
 * single-contact picker keeps working without the groups section.
 */
export function useClientBillingContactGroups(clientId: string | null | undefined) {
  const [groups, setGroups] = useState<IContactGroup[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!clientId) {
      setGroups([]);
      return;
    }
    let cancelled = false;
    getContactGroupsByClient(clientId)
      .then((result) => {
        if (cancelled) return;
        if (Array.isArray(result)) {
          setGroups(result);
          setError(null);
        } else {
          setGroups([]);
          setError(getErrorMessage(result));
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.error('Error loading contact groups for billing contact:', err);
        setGroups([]);
        setError(getErrorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [clientId]);

  return { groups, error };
}
