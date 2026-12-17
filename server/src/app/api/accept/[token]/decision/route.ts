import { NextRequest, NextResponse } from 'next/server';
import { enqueueCheckoutAcceptanceReceipt } from '@/lib/jobs/handlers/storeCheckoutAcceptanceReceiptHandler';
import { submitPublicAcceptanceDecision } from '@/lib/acceptance/publicAcceptance';
import { clientIpFromHeaders } from '@/lib/quote/publicQuoteOutcome';

/**
 * POST /api/accept/[token]/decision
 *
 * Unauthenticated accept/decline of a checkout by the holder of an emailed link (S33 / F034). All
 * authority lives in recordCheckoutAcceptanceDecision, which re-verifies the token inside the decision
 * transaction. An accepted decision queues the durable receipt job after commit; a receipt failure never
 * changes the response. The token is never logged.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const noStore = { 'Cache-Control': 'no-store' };

  let body: any;
  try {
    body = await request.json();
  } catch {
    body = null;
  }

  try {
    const outcome = await submitPublicAcceptanceDecision(
      token,
      body ?? {},
      { ip: clientIpFromHeaders(request.headers), userAgent: request.headers.get('user-agent') },
      { afterCommit: ({ tenant, decisionId }) => enqueueCheckoutAcceptanceReceipt(tenant, decisionId) },
    );
    switch (outcome.status) {
      case 'accepted':
      case 'declined':
        return NextResponse.json(outcome, { status: 200, headers: noStore });
      case 'invalid_input':
        return NextResponse.json(outcome, { status: 422, headers: noStore });
      case 'decided':
      case 'used':
      case 'changed':
        return NextResponse.json(outcome, { status: 409, headers: noStore });
      case 'rate_limited':
        return NextResponse.json(outcome, { status: 429, headers: noStore });
      case 'expired':
      case 'revoked':
        return NextResponse.json(outcome, { status: 410, headers: noStore });
      default:
        return NextResponse.json({ status: 'invalid' }, { status: 404, headers: noStore });
    }
  } catch (error) {
    console.error('Error submitting acceptance decision:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ status: 'error' }, { status: 500, headers: noStore });
  }
}

export const dynamic = 'force-dynamic';
