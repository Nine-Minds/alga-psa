import { getRunnerServiceToken } from '@shared/lib/serviceSecret';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { getInstallConfig, getExecutionAuthority } from '@ee/lib/extensions/installConfig';
import { assertRunnerAuth } from '@ee/lib/extensions/runnerAuth';

export const dynamic = 'force-dynamic';

const requestSchema = z.object({
  tenantId: z.string().min(1),
  extensionId: z.string().min(1),
  installId: z.string().uuid().optional(),
  actor: z.object({ id: z.string().uuid(), type: z.enum(['internal', 'client']), clientId: z.string().uuid().nullish() }).nullish(),
});

function ensureRunnerAuth(req: NextRequest) {
  assertRunnerAuth(
    req.headers.get('x-runner-auth'),
    process.env.RUNNER_CONFIG_API_TOKEN,
    process.env.RUNNER_STORAGE_API_TOKEN,
  );
}

export async function POST(req: NextRequest) {
  try {
    const serviceToken = req.headers.get('x-runner-service-token');
    if (serviceToken !== null) {
      assertRunnerAuth(serviceToken, getRunnerServiceToken());
    } else {
      ensureRunnerAuth(req);
    }
    const body = requestSchema.parse(await req.json());
    if (serviceToken !== null && (!body.installId || !z.string().uuid().safeParse(body.tenantId).success ||
        !z.string().uuid().safeParse(body.extensionId).success)) {
      return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
    }
    const result = body.installId ? await getExecutionAuthority(body, body.installId, body.actor ?? undefined) : await getInstallConfig(body);
    if (!result) {
      return NextResponse.json({ error: 'install_not_found' }, { status: 404 });
    }
    return NextResponse.json(result, { status: 200 });
  } catch (error: any) {
    const status = error?.status === 401 ? 401 : 500;
    if (status === 401) {
      return NextResponse.json({ error: 'unauthorized' }, { status });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'invalid_request', details: error.flatten() }, { status: 400 });
    }
    console.error('[ext-runner/install-config] unexpected', error);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
