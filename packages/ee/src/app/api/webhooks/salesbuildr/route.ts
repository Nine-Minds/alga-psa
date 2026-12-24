/** CE stub: the Salesbuildr integration exists in the Enterprise Edition only. */
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

export async function POST() {
  return NextResponse.json({ error: 'The Salesbuildr integration is only available in the Enterprise Edition' }, { status: 404 });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: { Allow: 'POST, OPTIONS' } });
}
