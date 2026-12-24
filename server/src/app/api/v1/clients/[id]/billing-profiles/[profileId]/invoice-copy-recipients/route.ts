/**
 * Invoice Copy Recipients API Routes
 * GET /api/v1/clients/{id}/billing-profiles/{profileId}/invoice-copy-recipients - list who gets a copy, the profile's own list
 * PUT /api/v1/clients/{id}/billing-profiles/{profileId}/invoice-copy-recipients - replace the profile's whole list
 */

import { ApiClientController } from '@/lib/api/controllers/ApiClientController';

const controller = new ApiClientController();

export const GET = controller.getBillingProfileInvoiceCopyRecipients();

export const PUT = controller.setBillingProfileInvoiceCopyRecipients();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
