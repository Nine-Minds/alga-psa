import { NextRequest, NextResponse } from 'next/server';
import { withApiKeyAuth } from '@/lib/api/middleware/apiAuthMiddleware';
import { BodyLimitError, readLimitedBody } from '@shared/lib/readLimitedBody';
import { ZodError } from 'zod';
import { bundleLimits } from '../../../lib/extensions/bundles/limits';
import { withPublisher, BundleHttpError, type Publisher } from '../../../lib/extensions/bundles/publisherAuth';
import { DuplicateExtensionVersionError } from '../../../lib/extensions/registry-v2';

export async function bundleJson(request: NextRequest) {
  try {
    return JSON.parse((await readLimitedBody(request, bundleLimits.manifest * 6 + 8192)).toString('utf8'));
  } catch (error) {
    if (error instanceof BodyLimitError) throw new BundleHttpError(413, 'BUNDLE_LIMIT', 'Request is too large');
    throw new BundleHttpError(400, 'BAD_REQUEST', 'Invalid JSON body');
  }
}

export function publisherRoute(handler: (publisher: Publisher, req: NextRequest) => Promise<unknown>) {
  const guarded = withPublisher(handler);
  const route = async (request: NextRequest) => {
    try {
      return NextResponse.json(await guarded(request));
    } catch (error) {
      if (error instanceof DuplicateExtensionVersionError) {
        return NextResponse.json({ success: false, error: { message: error.message, code: error.code, details: error.details } }, { status: 409 });
      }
      if (error instanceof BundleHttpError) {
        return NextResponse.json({ error: error.message, code: error.code, details: error.details }, { status: error.status });
      }
      if (error instanceof ZodError) return NextResponse.json({ error: 'Invalid bundle request' }, { status: 400 });
      if (error instanceof Error && error.name === 'AuthenticationError') {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return NextResponse.json({ error: 'Extension publishing failed' }, { status: 500 });
    }
  };
  return async (request: NextRequest) => {
    if (request.headers.has('x-api-key')) {
      return (await withApiKeyAuth(route, { deriveTenantFromKey: true }))(request);
    }
    const origin = request.headers.get('origin');
    if (origin && origin !== request.nextUrl.origin) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    return route(request);
  };
}
