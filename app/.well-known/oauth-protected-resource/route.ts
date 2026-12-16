import { SCOPE_READ, SCOPE_WRITE, siteResource } from '@/lib/api/resource';
import { DPOP_ALGS } from '@/lib/api/dpop';
import { authorizationServer } from '@/lib/api/issuer';

export const dynamic = 'force-dynamic';

/**
 * RFC 9728 protected resource metadata for the SITE — the one resource Northbound has.
 *
 * Poppy 1.0 §3.2: at https://{domain}/.well-known/oauth-protected-resource, `resource` MUST
 * be exactly https://{organization.domain}, and the authorization server listed is the
 * issuer. The agent API is not a resource of its own: it accepts the site's tokens, so
 * its 401s point here (lib/api/resource.ts, resourceMetadataUrl).
 *
 * In production the Agent Edge worker answers this path before it reaches Vercel. This
 * route is what answers on a preview deployment or a dev server, where a 401 would
 * otherwise point an agent at a 404.
 */
export async function GET(request: Request) {
  const issuer = await authorizationServer();

  if (!issuer) {
    return Response.json(
      {
        error: 'server_error',
        error_description:
          'Northbound cannot name its authorization server. Set DESCOPE_ISSUER, or '
          + 'DESCOPE_DISCOVERY_URL so it can be read from Descope.',
      },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }

  return Response.json(
    {
      resource: siteResource(request),
      resource_name: 'Northbound',
      authorization_servers: [issuer],
      scopes_supported: [SCOPE_READ, SCOPE_WRITE],
      bearer_methods_supported: ['header'],
      dpop_signing_alg_values_supported: [...DPOP_ALGS],
      dpop_bound_access_tokens_required: false,
    },
    { headers: { 'cache-control': 'public, max-age=300' } },
  );
}
