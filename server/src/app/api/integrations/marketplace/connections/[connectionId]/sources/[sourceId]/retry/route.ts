import {
  isEnterpriseMarketplaceEdition,
  marketplaceEeUnavailable,
} from '../../../../../_ceStub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type EeRouteModule = {
  POST?: (request: Request, context: { params: Promise<{ connectionId: string; sourceId: string }> }) => Promise<Response>;
};

let eeRouteModulePromise: Promise<EeRouteModule | null> | null = null;

async function loadEeRoute(): Promise<EeRouteModule | null> {
  if (!isEnterpriseMarketplaceEdition()) {
    return null;
  }
  if (!eeRouteModulePromise) {
    eeRouteModulePromise = import('@enterprise/app/api/integrations/marketplace/connections/[connectionId]/sources/[sourceId]/retry/route')
      .then((mod) => mod as unknown as EeRouteModule)
      .catch((error) => {
        console.error('[integrations/marketplace/connections/[connectionId]/sources/[sourceId]/retry] Failed to load EE route', error);
        return null;
      });
  }
  return eeRouteModulePromise;
}

export async function POST(request: Request, context: { params: Promise<{ connectionId: string; sourceId: string }> }): Promise<Response> {
  const eeRoute = await loadEeRoute();
  if (!eeRoute?.POST) {
    return marketplaceEeUnavailable();
  }
  return eeRoute.POST(request, context);
}
