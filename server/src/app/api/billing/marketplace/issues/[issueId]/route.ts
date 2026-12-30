import {
  isEnterpriseMarketplaceEdition,
  marketplaceEeUnavailable,
} from '../../_ceStub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type EeRouteModule = {
  GET?: (request: Request, context: { params: Promise<{ issueId: string }> }) => Promise<Response>;
};

let eeRouteModulePromise: Promise<EeRouteModule | null> | null = null;

async function loadEeRoute(): Promise<EeRouteModule | null> {
  if (!isEnterpriseMarketplaceEdition()) {
    return null;
  }
  if (!eeRouteModulePromise) {
    eeRouteModulePromise = import('@enterprise/app/api/billing/marketplace/issues/[issueId]/route')
      .then((mod) => mod as unknown as EeRouteModule)
      .catch((error) => {
        console.error('[billing/marketplace/issues/[issueId]] Failed to load EE route', error);
        return null;
      });
  }
  return eeRouteModulePromise;
}

export async function GET(request: Request, context: { params: Promise<{ issueId: string }> }): Promise<Response> {
  const eeRoute = await loadEeRoute();
  if (!eeRoute?.GET) {
    return marketplaceEeUnavailable();
  }
  return eeRoute.GET(request, context);
}
