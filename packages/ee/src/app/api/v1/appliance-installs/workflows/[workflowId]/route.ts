// Community Edition stub for /api/v1/appliance-installs/workflows/:workflowId
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  return NextResponse.json(
    { success: false, error: 'Appliance console is only available in Enterprise Edition.' },
    { status: 501 }
  );
}
