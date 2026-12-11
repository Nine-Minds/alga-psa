import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import type { IUser } from '@alga-psa/types';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  renderExternalLinkUrl,
  resolveExternalSystem,
  type IExternalEntityLink,
  type PortalTicketExternalLink,
} from '@alga-psa/types';

/** Call only after the portal's parent-ticket authorization succeeds. Not a server action. */
export async function loadPortalTicketExternalLinks(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  user: IUser,
): Promise<PortalTicketExternalLink[]> {
  // Labels, translated labels, and URLs all derive from the external ID.
  // Withhold the complete representation when its identity is not readable.
  if (!await canSearchTicketOrigins(trx, tenant, user)) return [];
  const db = tenantDb(trx, tenant);
  const rows: Pick<IExternalEntityLink, 'system' | 'external_id' | 'realm' | 'url'>[] = await db
    .table('external_entity_links')
    .where({ ticket_id: ticketId, entity_id: ticketId, entity_type: 'ticket', portal_visible: true })
    .select('system', 'external_id', 'realm', 'url')
    .orderBy('created_at').orderBy('link_id');
  if (rows.length === 0) return [];

  const systems = await db.table('tenant_external_systems').select('key', 'label', 'url_template');
  return rows.flatMap((row) => {
    const definition = resolveExternalSystem(systems, row.system);
    const url = renderExternalLinkUrl(definition, row);
    // Only explicitly supported text identities may omit a destination.
    // Do not turn unsafe or incomplete legacy links into visible records.
    if (!definition || (!url && !(definition.allowTextIdentity && !row.url))) return [];
    return [{ label: `${definition.label} · ${row.external_id}`, url,
      ...(definition.labelKey ? { labelKey: definition.labelKey, externalId: row.external_id } : {}),
    }];
  });
}
