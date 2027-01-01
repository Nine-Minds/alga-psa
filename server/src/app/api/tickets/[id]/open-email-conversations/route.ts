import { countOpenTicketEmailConversations } from '@alga-psa/tickets/actions/ticketConversationActions';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const count = await countOpenTicketEmailConversations(id);
    return Response.json({ count }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return new Response(null, { status: 503 });
  }
}
