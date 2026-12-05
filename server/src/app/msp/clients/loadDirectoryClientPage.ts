'use server';

import { loadClientListPage, type ClientPaginationParams } from '@alga-psa/clients/actions';
import { loadClientLogoThumbnailStreams } from '@/lib/loadClientLogoThumbnails';

export async function loadDirectoryClientPage(query: ClientPaginationParams, includeTicketCounts: boolean) {
  const page = await loadClientListPage({ ...query, loadLogos: false }, includeTicketCounts);
  return {
    ...page,
    logoThumbnails: loadClientLogoThumbnailStreams(page.clients.map((client) => client.client_id)).catch(() => ({})),
  };
}
