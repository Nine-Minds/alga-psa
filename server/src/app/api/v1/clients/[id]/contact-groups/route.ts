/**
 * GET /api/v1/clients/{id}/contact-groups - List the contact groups of a client
 * POST /api/v1/clients/{id}/contact-groups - Create a contact group
 */

import { ApiContactGroupController } from '@/lib/api/controllers/ApiContactGroupController';

const controller = new ApiContactGroupController();

export const GET = controller.listForClient();
export const POST = controller.createForClient();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
