import { publicOrigin } from '@/lib/api/resource';
import { mcpResource } from '@/lib/api/resource';
import { SAVED_CARD_HANDLER, UCP_VERSION } from '@/lib/api/ucp';

export const dynamic = 'force-dynamic';

/**
 * Northbound's UCP business profile: which UCP services, capabilities and payment handlers
 * it offers, and where.
 *
 * One service, dev.ucp.shopping over MCP, and one capability, checkout. Payment is the
 * store's own handler, camp.northbound.saved_card: the customer's saved card, charged by
 * Northbound, so no payment credential ever passes through a platform.
 */
export async function GET(request: Request) {
  const origin = publicOrigin(request);
  const spec = (path: string) => `https://ucp.dev/${UCP_VERSION}/${path}`;
  const handlerDoc = `${origin}/ucp/payment-handlers/saved-card`;

  return Response.json(
    {
      ucp: {
        version: UCP_VERSION,
        services: {
          'dev.ucp.shopping': [{
            version: UCP_VERSION,
            spec: spec('specification/overview'),
            transport: 'mcp',
            endpoint: mcpResource(request),
            schema: spec('services/shopping/mcp.openrpc.json'),
          }],
        },
        capabilities: {
          'dev.ucp.shopping.checkout': [{
            version: UCP_VERSION,
            spec: spec('specification/shopping/checkout'),
            schema: spec('schemas/shopping/checkout.json'),
          }],
        },
        payment_handlers: {
          [SAVED_CARD_HANDLER]: [{
            id: 'saved_card',
            version: UCP_VERSION,
            spec: handlerDoc,
            schema: handlerDoc,
            available_instruments: [{ type: 'card' }],
          }],
        },
      },
    },
    { headers: { 'cache-control': 'public, max-age=300' } },
  );
}
