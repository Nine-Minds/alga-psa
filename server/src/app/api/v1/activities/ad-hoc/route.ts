/**
 * Ad-hoc Activities API Route
 * POST /api/v1/activities/ad-hoc — create a personal ad-hoc to-do (self-assigned).
 *
 * Times are optional; when both are supplied the end must be after the start. Gated by
 * `user_schedule:read` (enforced inside the package core).
 */

import type { NextRequest } from 'next/server';
import { createAdHocActivityForApi } from '@alga-psa/user-activities/server/activity-actions';
import { createSuccessResponse, handleApiError } from '@/lib/api/middleware/apiMiddleware';
import { createAdHocActivitySchema } from '@/lib/api/schemas/activitySchemas';
import { resolveActivityAuthContext, runWithActivityAuth, classifyActivityError } from '../utils';

export async function POST(req: NextRequest) {
  try {
    const auth = await resolveActivityAuthContext(req);
    const { tenant, user } = auth;
    const body = createAdHocActivitySchema.parse(await req.json().catch(() => ({})));

    const created = await runWithActivityAuth(auth, () =>
      createAdHocActivityForApi(user, tenant, {
        title: body.title,
        notes: body.notes,
        scheduledStart: body.scheduledStart,
        scheduledEnd: body.scheduledEnd,
      }),
    );

    return createSuccessResponse(created, 201);
  } catch (error) {
    return handleApiError(classifyActivityError(error));
  }
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
