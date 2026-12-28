import { NextRequest, NextResponse } from 'next/server';

import {
  getRunnerBackend,
  RunnerConfigError,
  RunnerRequestError,
  filterHopByHopHeaders,
} from '@product/ext-proxy/ee/runner-backend';

export const dynamic = 'force-dynamic';

type RouteParams = { path?: string[] };

async function proxyRequest(
  req: NextRequest,
  ctx: { params: RouteParams | Promise<RouteParams> },
) {
  const routeParams = await ctx.params;
  const pathParts = Array.isArray(routeParams?.path) ? routeParams!.path : [];
  if (pathParts[0] !== 'ext-ui' || pathParts.length < 4 ||
      pathParts.some(part => !part || part === '.' || part === '..' || /[\\/?#%]/.test(part))) {
    return NextResponse.json({ error: 'invalid_static_path' }, { status: 404 });
  }
  const upstreamPath = pathParts.map(encodeURIComponent).join('/');
  const url = new URL(req.url);

  try {
    const upstreamResp = await getRunnerBackend().fetchStaticAsset({
      path: upstreamPath,
      search: url.search,
      method: req.method,
      headers: req.headers,
    });

    const headers = new Headers(filterHopByHopHeaders(upstreamResp.headers));
    headers.delete('set-cookie');
    headers.append('content-security-policy', 'sandbox allow-scripts allow-forms allow-popups');
    headers.set('x-content-type-options', 'nosniff');
    headers.set('cache-control', 'private, no-cache');
    headers.set('access-control-allow-origin', '*');
    return new NextResponse(req.method === 'HEAD' || upstreamResp.status === 304 ? null : upstreamResp.body, {
      status: upstreamResp.status,
      headers,
    });
  } catch (error: any) {
    if (error instanceof RunnerConfigError) {
      console.error('[runner-proxy] Runner configuration error:', error.message);
      return NextResponse.json({ error: 'runner_not_configured' }, { status: 500 });
    }
    if (error instanceof RunnerRequestError) {
      console.error('[runner-proxy] Runner request error:', error.message, { backend: error.backend });
      return NextResponse.json({ error: 'runner_unreachable' }, { status: 502 });
    }
    if (error?.name === 'AbortError') {
      return NextResponse.json({ error: 'runner_timeout' }, { status: 504 });
    }
    console.error('[runner-proxy] Unexpected error:', error);
    return NextResponse.json({ error: 'runner_proxy_error' }, { status: 502 });
  }
}

export async function GET(
  req: NextRequest,
  ctx: { params: RouteParams | Promise<RouteParams> },
) {
  return proxyRequest(req, ctx);
}

export async function HEAD(
  req: NextRequest,
  ctx: { params: RouteParams | Promise<RouteParams> },
) {
  return proxyRequest(req, ctx);
}
