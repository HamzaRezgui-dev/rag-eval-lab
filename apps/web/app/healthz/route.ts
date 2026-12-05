// Liveness only, no dependencies (system-design 7.2): if web depended on api here,
// an api problem would take the whole site off the Traefik router.
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json({ status: 'ok' }, { headers: { 'cache-control': 'no-store' } });
}
