/**
 * Client Billing Profiles API Route
 * GET /api/v1/clients/{id}/billing-profiles - list the client's billing profiles
 * POST /api/v1/clients/{id}/billing-profiles - create a billing profile
 */

import { ApiClientController } from '@/lib/api/controllers/ApiClientController';

const controller = new ApiClientController();

export const GET = controller.listBillingProfiles();

export const POST = controller.createBillingProfile();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
