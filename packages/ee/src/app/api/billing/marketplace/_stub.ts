export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function marketplaceEeUnavailable(): Response {
  return new Response(
    JSON.stringify({
      success: false,
      code: 'edition_unavailable',
      error: 'Marketplace operations require Alga PSA Enterprise Edition.',
    }),
    {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }
  );
}
