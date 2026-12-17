import { SCOPE_READ, SCOPE_WRITE } from '@/lib/api/resource';
import { DPOP_ALGS } from '@/lib/api/dpop';
import { authorizationServer } from '@/lib/api/issuer';
import { mcpResource } from '@/lib/api/resource';

export const dynamic = 'force-dynamic';

/**
 * RFC 9728 protected resource metadata for the MCP server, at the path RFC 9728 §3.1 derives
 * from its URL.
 *
 * ITS OWN RESOURCE, NOT THE SITE'S. Poppy 1.0 §7: an agent requests a token with `resource`
 * set to the MCP server's URL from poppy.json, and this document's `resource` MUST equal that
 * URL. The issuer is the Company's, as §7 requires of an MCP server offering account access.
 *
 * In production the Agent Edge worker currently answers every path under
 * /.well-known/oauth-protected-resource with the site's document, so this route is only
 * reached once the worker forwards this path to the store.
 */
export async function GET(request: Request) {
  const issuer = await authorizationServer();
  if (!issuer) {
    return Response.json(
      { error: 'server_error', error_description: 'Northbound cannot name its authorization server. Set DESCOPE_ISSUER or DESCOPE_DISCOVERY_URL.' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }

  return Response.json(
    {
      resource: mcpResource(request),
      resource_name: 'Northbound MCP',
      authorization_servers: [issuer],
      scopes_supported: [SCOPE_READ, SCOPE_WRITE],
      bearer_methods_supported: ['header'],
      dpop_signing_alg_values_supported: [...DPOP_ALGS],
      dpop_bound_access_tokens_required: false,
    },
    { headers: { 'cache-control': 'public, max-age=300' } },
  );
}
