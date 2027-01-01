/**
 * GET /api/v1/contacts/{id}/contact-groups - List the groups a contact is in
 * PUT /api/v1/contacts/{id}/contact-groups - Replace the groups of a contact
 */

import { ApiContactGroupController } from '@/lib/api/controllers/ApiContactGroupController';

const controller = new ApiContactGroupController();

export const GET = controller.listForContact();
export const PUT = controller.replaceForContact();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
