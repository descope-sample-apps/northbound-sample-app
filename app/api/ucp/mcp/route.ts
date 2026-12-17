import { handleMcp } from '@/lib/agentSession/mcp/server';

export const dynamic = 'force-dynamic';

/**
 * Northbound's MCP server, with checkout as UCP's checkout capability. See
 * lib/agentSession/mcp/server.ts. Advertised in poppy.json (`apis`, type mcp) and in the
 * UCP profile at /.well-known/ucp.
 */
export const POST = (request: Request) => handleMcp(request);

/** Stateless: no SSE stream to open and no session to end (Streamable HTTP allows 405 for both). */
function notAllowed() {
  return new Response(null, { status: 405, headers: { allow: 'POST' } });
}

export const GET = notAllowed;
export const DELETE = notAllowed;
