import {
  isEnterpriseMarketplaceEdition,
  marketplaceEeUnavailable,
} from '../../_ceStub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type EeRouteModule = {
  PATCH?: (request: Request, context: { params: Promise<{ connectionId: string }> }) => Promise<Response>;
};

let eeRouteModulePromise: Promise<EeRouteModule | null> | null = null;

async function loadEeRoute(): Promise<EeRouteModule | null> {
  if (!isEnterpriseMarketplaceEdition()) {
    return null;
  }
  if (!eeRouteModulePromise) {
    eeRouteModulePromise = import('@enterprise/app/api/integrations/marketplace/connections/[connectionId]/route')
      .then((mod) => mod as unknown as EeRouteModule)
      .catch((error) => {
        console.error('[integrations/marketplace/connections/[connectionId]] Failed to load EE route', error);
        return null;
      });
  }
  return eeRouteModulePromise;
}

export async function PATCH(request: Request, context: { params: Promise<{ connectionId: string }> }): Promise<Response> {
  const eeRoute = await loadEeRoute();
  if (!eeRoute?.PATCH) {
    return marketplaceEeUnavailable();
  }
  return eeRoute.PATCH(request, context);
}
