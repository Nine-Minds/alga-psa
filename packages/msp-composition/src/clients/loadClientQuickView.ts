'use server';

import { getClientByIdForAssets } from '@alga-psa/assets/actions/clientLookupActions';
import { listClientInboundEmailDomains } from '@alga-psa/clients/actions/clientInboundEmailDomainActions';
import { listClientNameAliases } from '@alga-psa/clients/actions/clientNameAliasActions';
import { canManageEntraSync } from '@alga-psa/clients/actions/entraClientSyncActions';
import { listInboundTicketDestinationOptions } from '@alga-psa/clients/actions/inboundTicketDestinationActions';
import { getSlaPolicies } from '@alga-psa/sla/actions/slaActions';
import { findTagsByEntityId } from '@alga-psa/tags/actions/tagActions';
import { getAllUsersBasic } from '@alga-psa/user-composition/actions/userQueryActions';

export async function loadClientQuickView(clientId: string) {
  const client = await getClientByIdForAssets(clientId);
  if (!client) return null;

  // Each read retains its own authorization. Flight delivers the client
  // immediately and resolves the supporting fields independently.
  return {
    client,
    fields: {
      users: getAllUsersBasic(),
      tags: findTagsByEntityId(clientId, 'client'),
      slaPolicies: getSlaPolicies().then((result) => Array.isArray(result) ? result : []),
      inboundDomains: listClientInboundEmailDomains(clientId),
      inboundDestinations: listInboundTicketDestinationOptions(),
      aliases: listClientNameAliases(clientId),
      entraPermission: canManageEntraSync(),
    },
  };
}
