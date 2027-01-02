import { NextRequest } from 'next/server';
import { handleWorkflowV2ApiError, workflowV2ActionResponse } from 'server/src/lib/api/workflowRuntimeV2Api';
import { publishWorkflowDefinitionAction } from '@alga-psa/workflows/actions';

export async function POST(req: NextRequest, { params }: { params: Promise<{ workflowId: string; version: string }> }) {
  try {
    const resolvedParams = await params;
    const body = await req.json().catch(() => ({}));
    const result = await publishWorkflowDefinitionAction({
      workflowId: resolvedParams.workflowId,
      version: resolvedParams.version,
      definition: body?.definition
    });
    return workflowV2ActionResponse(result);
  } catch (error) {
    return handleWorkflowV2ApiError(error);
  }
}
