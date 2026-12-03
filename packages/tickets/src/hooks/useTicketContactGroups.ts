'use client';

import { useEffect, useState } from 'react';
import type { IContactGroup } from '@alga-psa/types';
import { getTicketContactGroupsByClient } from '../actions/ticketActions';

export function useTicketContactGroups(clientId?: string | null, includeMembers = false) {
  const [groups, setGroups] = useState<IContactGroup[]>([]);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    let active = true;
    setGroups([]);
    setError(null);
    if (!clientId) {
      return () => { active = false; };
    }

    getTicketContactGroupsByClient(clientId, true, includeMembers)
      .then((result) => {
        if (active) setGroups(result);
      }).catch((cause: unknown) => {
        console.error('Error loading ticket contact groups:', cause);
        if (active) {
          setError(cause instanceof Error ? cause : new Error(String(cause)));
        }
      });

    return () => { active = false; };
  }, [clientId, includeMembers]);

  return { groups, error };
}
