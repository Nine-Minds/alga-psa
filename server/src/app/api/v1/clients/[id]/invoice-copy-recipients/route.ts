/**
 * Invoice Copy Recipients API Routes
 * GET /api/v1/clients/{id}/invoice-copy-recipients - list who gets a copy, the client's own list
 * PUT /api/v1/clients/{id}/invoice-copy-recipients - replace the client's whole list
 */

import { ApiClientController } from '@/lib/api/controllers/ApiClientController';

const controller = new ApiClientController();

export const GET = controller.getInvoiceCopyRecipients();

export const PUT = controller.setInvoiceCopyRecipients();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
