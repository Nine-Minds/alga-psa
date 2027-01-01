/**
 * GET /api/v1/teams/[id]/hierarchy - Get a team as a hierarchy root
 * POST and DELETE require team:update and return 501.
 */

import { ApiTeamController } from '@/lib/api/controllers/ApiTeamController';

const controller = new ApiTeamController();

export const GET = controller.getTeamHierarchyById();
export const POST = controller.rejectHierarchyMutation();
export const DELETE = controller.rejectHierarchyMutation();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
