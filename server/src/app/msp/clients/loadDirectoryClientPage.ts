'use server';

import { loadClientListPage, type ClientPaginationParams } from '@alga-psa/clients/actions';
import { loadClientLogoThumbnails } from '@/lib/loadClientLogoThumbnails';

export async function loadDirectoryClientPage(query: ClientPaginationParams, includeTicketCounts: boolean) {
  const page = await loadClientListPage({ ...query, loadLogos: false }, includeTicketCounts);
  return {
    ...page,
    logoThumbnails: loadClientLogoThumbnails(page.clients.map((client) => client.client_id)).catch(() => ({})),
  };
}
