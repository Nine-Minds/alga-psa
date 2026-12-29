import { publisherRoute } from '../publisherRoute';
import { stageBundle } from '../../../../lib/extensions/bundles/publication';
import { BundleHttpError } from '../../../../lib/extensions/bundles/publisherAuth';

export const POST = publisherRoute(async (publisher, request) => {
  const query = request.nextUrl.searchParams;
  const size = Number(query.get('size'));
  const contentLength = request.headers.get('content-length');
  if (!request.body || (contentLength !== null && Number(contentLength) !== size)) {
    throw new BundleHttpError(400, 'BAD_REQUEST', 'Missing body or conflicting upload size');
  }
  return stageBundle(publisher, {
    filename: query.get('filename') ?? '', size,
    declaredHash: query.get('declaredHash') ?? undefined,
    contentType: request.headers.get('content-type') ?? undefined,
    stream: request.body,
  });
});
