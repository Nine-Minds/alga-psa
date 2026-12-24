import { isEnterpriseEdition, eeUnavailable, telephonyOptionsResponse } from '../../../_ceStub';
import { buildZoomPhoneRouteDeps } from '@/lib/telephony/zoomPhoneRouteDeps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ tenantSlug: string }> }) {
  if (!isEnterpriseEdition) return eeUnavailable();
  const { tenantSlug } = await context.params;
  const { handleZoomWebhook } = await import('@alga-psa/ee-zoom-phone');
  return handleZoomWebhook(request, tenantSlug, buildZoomPhoneRouteDeps());
}

export async function OPTIONS() {
  return telephonyOptionsResponse('POST, OPTIONS');
}
