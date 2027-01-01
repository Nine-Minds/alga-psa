/**
 * Client Billing Profile API Route
 * GET /api/v1/clients/{id}/billing-profiles/{profileId} - get one billing profile
 * PATCH|PUT /api/v1/clients/{id}/billing-profiles/{profileId} - change the fields that are sent
 * DELETE /api/v1/clients/{id}/billing-profiles/{profileId} - delete an unused billing profile
 */

import { ApiClientController } from '@/lib/api/controllers/ApiClientController';

const controller = new ApiClientController();

export const GET = controller.getBillingProfile();

export const PATCH = controller.updateBillingProfile();

export const PUT = controller.updateBillingProfile();

export const DELETE = controller.deleteBillingProfile();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
