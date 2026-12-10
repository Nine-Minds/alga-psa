import { editionGateResponse } from '@/lib/editionGating/response';
import type { EditionGatedFeature } from '@/lib/editionGating/types';

/**
 * Exposes a route that lives in ee/server through the app that is actually built (server/).
 * Next only serves files under server/src/app, so an ee/server route without such a
 * delegate is a 404 in production.
 *
 * Holds no auth logic: the EE handler authenticates and authorizes. CE builds get the
 * edition-gate 403, and an EE module that fails to load throws (500) rather than answering.
 */
type RouteHandler = (request: Request, context: any) => Promise<Response>;

export function createEeRouteDelegate(
  feature: EditionGatedFeature,
  label: string,
  load: () => Promise<unknown>,
): (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE') => RouteHandler {
  return (method) => async (request, context) => {
    const isEnterpriseEdition =
      (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
      (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise';
    if (!isEnterpriseEdition) {
      return editionGateResponse(feature);
    }

    const handler = ((await load()) as Record<string, RouteHandler | undefined>)[method];
    if (!handler) {
      throw new Error(`[${label}] Enterprise route does not export ${method}`);
    }
    return handler(request, context);
  };
}
