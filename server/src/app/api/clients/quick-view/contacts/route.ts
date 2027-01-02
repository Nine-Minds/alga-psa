import { NextRequest, NextResponse } from 'next/server';
import { AuthenticationError } from '@alga-psa/auth';
import {
  getProjectClientLocationContactsQuickView,
  getProjectClientQuickViewContacts,
} from '@alga-psa/projects/actions/projectActions';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const clientId = searchParams.get('clientId');
  const sourceProjectId = searchParams.get('sourceProjectId') ?? undefined;
  const roster = searchParams.get('roster');
  if (!clientId || sourceProjectId === '' || (roster !== 'default' && roster !== 'locations')) {
    return new NextResponse(null, { status: 400, headers });
  }

  try {
    const contacts = roster === 'locations'
      ? await getProjectClientLocationContactsQuickView(clientId, sourceProjectId)
      : await getProjectClientQuickViewContacts(clientId, sourceProjectId);
    return NextResponse.json(contacts, { headers });
  } catch (error) {
    if (error instanceof AuthenticationError) return new NextResponse(null, { status: 401, headers });
    if (error instanceof Error && error.message.startsWith('Permission denied')) {
      return new NextResponse(null, { status: 403, headers });
    }
    console.error('Failed to read Quick View contacts:', error);
    return new NextResponse(null, { status: 500, headers });
  }
}
