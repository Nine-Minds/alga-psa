import { NextRequest } from 'next/server';
import { isEnterpriseEdition, eeUnavailable, telephonyOptionsResponse } from '../../../_ceStub';
import { buildYeastarRouteDeps } from '@/lib/telephony/yeastarRouteDeps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ tenantSlug: string }> },
): Promise<Response> {
  if (!isEnterpriseEdition) {
    return eeUnavailable();
  }
  const { tenantSlug } = await context.params;
  const { handleYeastarEvents } = await import('@alga-psa/ee-yeastar/lib/server');
  return handleYeastarEvents(request, tenantSlug, buildYeastarRouteDeps());
}

export async function OPTIONS(): Promise<Response> {
  return telephonyOptionsResponse('POST, OPTIONS');
}
