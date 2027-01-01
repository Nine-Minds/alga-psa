/**
 * GET /api/v1/clients/{id}/contact-groups/{groupId}/members - List the members
 * POST /api/v1/clients/{id}/contact-groups/{groupId}/members - Add members
 * PUT /api/v1/clients/{id}/contact-groups/{groupId}/members - Replace the members
 */

import { ApiContactGroupController } from '@/lib/api/controllers/ApiContactGroupController';

const controller = new ApiContactGroupController();

export const GET = controller.listMembers();
export const POST = controller.addMembers();
export const PUT = controller.replaceMembers();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
