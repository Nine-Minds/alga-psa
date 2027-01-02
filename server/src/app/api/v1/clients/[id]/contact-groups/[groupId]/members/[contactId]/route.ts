/**
 * DELETE /api/v1/clients/{id}/contact-groups/{groupId}/members/{contactId} - Remove a member
 */

import { ApiContactGroupController } from '@/lib/api/controllers/ApiContactGroupController';

const controller = new ApiContactGroupController();

export const DELETE = controller.removeMember();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
