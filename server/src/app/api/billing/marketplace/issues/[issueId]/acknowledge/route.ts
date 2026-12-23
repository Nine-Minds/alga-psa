import {
  isEnterpriseMarketplaceEdition,
  marketplaceEeUnavailable,
} from '../../../_ceStub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type EeRouteModule = {
  POST?: (request: Request, context: { params: Promise<{ issueId: string }> }) => Promise<Response>;
};

let eeRouteModulePromise: Promise<EeRouteModule | null> | null = null;

async function loadEeRoute(): Promise<EeRouteModule | null> {
  if (!isEnterpriseMarketplaceEdition()) {
    return null;
  }
  if (!eeRouteModulePromise) {
    eeRouteModulePromise = import('@enterprise/app/api/billing/marketplace/issues/[issueId]/acknowledge/route')
      .then((mod) => mod as unknown as EeRouteModule)
      .catch((error) => {
        console.error('[billing/marketplace/issues/[issueId]/acknowledge] Failed to load EE route', error);
        return null;
      });
  }
  return eeRouteModulePromise;
}

export async function POST(request: Request, context: { params: Promise<{ issueId: string }> }): Promise<Response> {
  const eeRoute = await loadEeRoute();
  if (!eeRoute?.POST) {
    return marketplaceEeUnavailable();
  }
  return eeRoute.POST(request, context);
}
