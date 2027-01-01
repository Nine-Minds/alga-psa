/**
 * Ad-hoc Activity by ID API Route
 * PATCH  /api/v1/activities/ad-hoc/[id] — update title / notes / optional times.
 * DELETE /api/v1/activities/ad-hoc/[id] — permanently delete the ad-hoc item.
 *
 * Both follow the schedule's own edit rules (enforced inside the package core): the sole
 * assignee, a calendar editor, or a `user_schedule:update` holder. Private items can only be
 * changed by their sole assignee.
 */

import type { NextRequest } from 'next/server';
import {
  updateAdHocActivityForApi,
  getAdHocActivityAsActivityForApi,
  deleteAdHocActivityForApi,
} from '@alga-psa/user-activities/server/activity-actions';
import { createSuccessResponse, handleApiError } from '@/lib/api/middleware/apiMiddleware';
import { updateAdHocActivitySchema } from '@/lib/api/schemas/activitySchemas';
import { resolveActivityAuthContext, runWithActivityAuth, classifyActivityError } from '../../utils';

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await resolveActivityAuthContext(req);
    const { tenant, user } = auth;
    const body = updateAdHocActivitySchema.parse(await req.json().catch(() => ({})));

    const updated = await runWithActivityAuth(auth, async () => {
      await updateAdHocActivityForApi(user, tenant, id, {
        title: body.title,
        notes: body.notes,
        scheduledStart: body.scheduledStart,
        scheduledEnd: body.scheduledEnd,
      });
      return getAdHocActivityAsActivityForApi(user, tenant, id);
    });

    return createSuccessResponse(updated);
  } catch (error) {
    return handleApiError(classifyActivityError(error));
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await resolveActivityAuthContext(req);
    const { tenant, user } = auth;

    await runWithActivityAuth(auth, () => deleteAdHocActivityForApi(user, tenant, id));

    return createSuccessResponse(null, 204);
  } catch (error) {
    return handleApiError(classifyActivityError(error));
  }
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
