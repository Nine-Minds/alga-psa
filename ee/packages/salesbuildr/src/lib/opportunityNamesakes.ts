/**
 * Which AlgaPSA opportunities a Salesbuildr opportunity without a link may
 * already be. Creating a deal that exists would put its value in the pipeline
 * twice, so whatever its status, one with the same name and company has to be
 * told apart by the admin first. The worker asks this to propose the match, and
 * the web app asks it again right before it creates the opportunity.
 */
import type { Knex } from 'knex';
import type { SalesbuildrLinkMetadata } from './contracts';
import { getLinks, isLinked, linkQuery, type LinkScope, type SalesbuildrLink } from './links';
import { opportunityMatchKey } from './matching';
import { existingOpportunityIds, opportunitiesOfClients } from './sources';

type Conn = Knex | Knex.Transaction;

export interface Newcomer {
  externalId: string;
  /** The AlgaPSA client its company is linked to. */
  clientId: string;
  name: string | null;
}

export interface Namesake {
  opportunityId: string;
  title: string;
  status: 'open' | 'won' | 'lost';
  updatedAt: Date;
  link: SalesbuildrLink | null;
}

/**
 * The namesakes that may be this deal. One that is linked has its counterpart.
 * One the admin kept separate (`separateFrom`) is a deal of its own, and when it
 * was closed, that answer also covers the older closed deals of the same name.
 */
export function possiblePairs(externalId: string, namesakes: readonly Namesake[]): Namesake[] {
  const separate = ({ link }: Namesake) => link?.metadata.separateFrom;
  const told = namesakes.some((namesake) => namesake.status !== 'open' && separate(namesake)?.includes(externalId));
  return namesakes.filter((namesake) => !(namesake.link && isLinked(namesake.link)) && !separate(namesake) && (!told || namesake.status === 'open'));
}

/** Per newcomer, what it may be. Open ones first, then the latest. */
export async function pairsFor(conn: Conn, scope: LinkScope, newcomers: readonly Newcomer[]): Promise<Map<string, Namesake[]>> {
  const keys = new Set(newcomers.map(({ clientId, name }) => opportunityMatchKey(clientId, name)));
  const rows = (await opportunitiesOfClients(conn, scope.tenant, [...new Set(newcomers.map(({ clientId }) => clientId))]))
    .filter((row) => keys.has(opportunityMatchKey(row.client_id, row.title)));
  const links = await getLinks(conn, scope, 'opportunity', rows.map((row) => row.opportunity_id));
  const byKey = new Map<string, Namesake[]>();
  for (const row of rows) {
    const key = opportunityMatchKey(row.client_id, row.title);
    byKey.set(key, [...byKey.get(key) ?? [], {
      opportunityId: row.opportunity_id, title: row.title, status: row.status, updatedAt: row.updated_at, link: links.get(row.opportunity_id) ?? null,
    }]);
  }
  for (const list of byKey.values()) {
    list.sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }
  return new Map(newcomers.map(({ externalId, clientId, name }) => [externalId, possiblePairs(externalId, byKey.get(opportunityMatchKey(clientId, name)) ?? [])]));
}

/**
 * Salesbuildr opportunities offered as a match for an AlgaPSA one. Excluding the
 * AlgaPSA opportunity keeps the pair out of the sync; it does not make them two deals.
 */
export async function offeredOpportunityIds(conn: Conn, scope: LinkScope): Promise<Set<string>> {
  const rows: Array<{ alga_entity_id: string; metadata: SalesbuildrLinkMetadata | null }> = await linkQuery(conn, scope, 'opportunity')
    .whereIn('sync_status', ['proposed', 'excluded']).whereRaw("metadata->'candidates' IS NOT NULL").select('alga_entity_id', 'metadata');
  const present = await existingOpportunityIds(conn, scope.tenant, rows.map((row) => row.alga_entity_id));
  return new Set(rows.filter((row) => present.has(row.alga_entity_id)).flatMap((row) => (row.metadata?.candidates ?? []).map(({ id }) => id)));
}

export async function mayExistAlready(conn: Conn, scope: LinkScope, newcomer: Newcomer): Promise<boolean> {
  return (await pairsFor(conn, scope, [newcomer])).get(newcomer.externalId)!.length > 0
    || (await offeredOpportunityIds(conn, scope)).has(newcomer.externalId);
}
