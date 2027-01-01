/**
 * Ticket Project Link Item API Routes
 * PATCH  /api/v1/tickets/{id}/project-links/{linkId} - Change whether the link's time bills as project work
 * DELETE /api/v1/tickets/{id}/project-links/{linkId} - Unlink the ticket from the project task
 */
import { ApiProjectController } from 'server/src/lib/api/controllers/ApiProjectController';

const controller = new ApiProjectController();

export const PATCH = controller.updateTicketProjectLink();
export const DELETE = controller.deleteTicketProjectLink();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
