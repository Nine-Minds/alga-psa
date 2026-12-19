import {
  isEnterpriseMarketplaceEdition,
  marketplaceEeUnavailable,
} from '../_ceStub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type EeRouteModule = {
  GET?: (request: Request) => Promise<Response>;
  POST?: (request: Request) => Promise<Response>;
};

let eeRouteModulePromise: Promise<EeRouteModule | null> | null = null;

async function loadEeRoute(): Promise<EeRouteModule | null> {
  if (!isEnterpriseMarketplaceEdition()) {
    return null;
  }
  if (!eeRouteModulePromise) {
    eeRouteModulePromise = import('@enterprise/app/api/integrations/marketplace/connections/route')
      .then((mod) => mod as unknown as EeRouteModule)
      .catch((error) => {
        console.error('[integrations/marketplace/connections] Failed to load EE route', error);
        return null;
      });
  }
  return eeRouteModulePromise;
}

export async function GET(request: Request): Promise<Response> {
  const eeRoute = await loadEeRoute();
  if (!eeRoute?.GET) {
    return marketplaceEeUnavailable();
  }
  return eeRoute.GET(request);
}

export async function POST(request: Request): Promise<Response> {
  const eeRoute = await loadEeRoute();
  if (!eeRoute?.POST) {
    return marketplaceEeUnavailable();
  }
  return eeRoute.POST(request);
}
