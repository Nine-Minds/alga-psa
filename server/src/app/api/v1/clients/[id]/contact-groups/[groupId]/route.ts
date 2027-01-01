/**
 * GET /api/v1/clients/{id}/contact-groups/{groupId} - Get a contact group with its members
 * PUT /api/v1/clients/{id}/contact-groups/{groupId} - Update a contact group
 * DELETE /api/v1/clients/{id}/contact-groups/{groupId} - Delete a contact group
 */

import { ApiContactGroupController } from '@/lib/api/controllers/ApiContactGroupController';

const controller = new ApiContactGroupController();

export const GET = controller.getGroup();
export const PUT = controller.updateGroup();
export const DELETE = controller.deleteGroup();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
