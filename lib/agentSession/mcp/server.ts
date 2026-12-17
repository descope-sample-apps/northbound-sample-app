import { allows, authenticateAgent, insufficientScope } from '@/lib/api/bearer';
import { publicOrigin } from '@/lib/api/resource';
import { withProtocolLog } from '@/lib/api/protocolLog';
import { addressShape, orderDetailShape, orderSummaryShape, productShape } from '@/lib/api/shapes';
import { addressFromBody } from '@/lib/api/addressBody';
import { upsertAddress } from '@/lib/services/addresses';
import type { AgentSession } from '@/lib/agentSession/descope';
import { mcpMetadataUrl, mcpResource } from '@/lib/api/resource';
import { getProductBySlug, searchProducts } from '@/lib/services/catalog';
import { ServiceError } from '@/lib/services/errors';
import { getOrder, listOrders } from '@/lib/services/orders';
import {
  cancelCheckout, completeCheckout, createCheckout, getCheckout, updateCheckout,
  SAVED_CARD_HANDLER, SHIPPING_EXTENSION, UcpInputError, type CheckoutInput, type UcpContext,
} from '@/lib/agentSession/ucp/checkouts';

/**
 * Northbound's MCP server: the agent API as MCP tools, with checkout as UCP's checkout
 * capability (dev.ucp.shopping.checkout) over its MCP binding.
 *
 * STREAMABLE HTTP, STATELESS, JSON ONLY. Every call is one POST of one JSON-RPC message,
 * answered with application/json; there is no session, no SSE stream and no batching. That
 * is a valid Streamable HTTP server (the transport lets a server answer a request with plain
 * JSON), it is what Google's UCP MCP transport asks for, and it runs on Vercel unchanged.
 *
 * ITS OWN RESOURCE. Poppy 1.0 §7: an agent asks for a token whose `resource` is this
 * server's URL, and that token works here and nowhere else. So tokens are verified with this
 * URL as the only audience (not the site's), and challenges point to this URL's own
 * protected resource metadata, app/.well-known/oauth-protected-resource/api/ucp/mcp.
 *
 * SIGNED OUT IS ENOUGH TO BROWSE. initialize, tools/list, search_products and get_product
 * need no token, as browsing the website needs no account. A tool that reads or buys for
 * the customer answers a request without one with HTTP 401, which is how an MCP client
 * learns to sign in.
 */

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];


type JsonRpcId = string | number | null;
type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** null: anyone. 'read': orders:read or orders:write. 'write': orders:write. */
  needs: null | 'read' | 'write';
  run: (args: Record<string, unknown>, call: Call) => Promise<unknown>;
};
type Call = { request: Request; origin: string; session?: AgentSession; scheme?: 'Bearer' | 'DPoP' };

/** A refusal that has to be an HTTP response, such as the 403 that asks for orders:write. */
class HttpRefusal extends Error {
  constructor(readonly response: Response) { super('http refusal'); }
}

const META_SCHEMA = {
  type: 'object',
  description: 'UCP request metadata. `ucp-agent.profile` is the calling platform\'s UCP profile URL.',
  properties: {
    'ucp-agent': { type: 'object', properties: { profile: { type: 'string', format: 'uri' } } },
    'idempotency-key': { type: 'string', description: 'A fresh UUID for each distinct attempt; reuse it to retry the same one.' },
  },
};

const CHECKOUT_SCHEMA = {
  type: 'object',
  description: 'The checkout contents. update_checkout replaces them: anything left out goes back to its default.',
  properties: {
    line_items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          item: { type: 'object', properties: { id: { type: 'string', description: 'The product slug, from search_products.' } }, required: ['id'] },
          quantity: { type: 'integer', minimum: 1, maximum: 99 },
        },
        required: ['item', 'quantity'],
      },
    },
    payment: {
      type: 'object',
      description: `Which saved card to charge. Omit for the customer's default. Northbound charges it itself (handler ${SAVED_CARD_HANDLER}); never send card details.`,
      properties: {
        instruments: {
          type: 'array',
          maxItems: 1,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'A saved card id from the checkout\'s payment.instruments, like "card_12".' },
              handler_id: { type: 'string', const: SAVED_CARD_HANDLER },
            },
            required: ['id'],
          },
        },
      },
    },
    [SHIPPING_EXTENSION]: {
      type: 'object',
      description: 'Which saved address to ship to. Omit for the customer\'s default; the checkout lists the choices.',
      properties: { address_id: { type: 'integer' } },
    },
  },
  required: ['line_items'],
};

function str(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || !value) throw new UcpInputError(`${name} is required`);
  return value;
}

function ucpContext(call: Call): UcpContext {
  return { session: call.session!, origin: call.origin };
}

function checkoutArg(args: Record<string, unknown>): CheckoutInput {
  const checkout = args.checkout;
  if (!checkout || typeof checkout !== 'object' || Array.isArray(checkout)) throw new UcpInputError('checkout is required');
  if ('id' in checkout) throw new UcpInputError('checkout must not carry an id; pass it as the id argument');
  return checkout as CheckoutInput;
}

const TOOLS: Tool[] = [
  {
    name: 'search_products',
    title: 'Search products',
    description: 'Search Northbound\'s catalog. No sign-in needed. Each product\'s slug is what checkout line items use as item.id.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words in the product name.' },
        category: { type: 'string', description: 'A category slug.' },
        page: { type: 'integer', minimum: 1 },
        per_page: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    needs: null,
    run: async (args, call) => {
      const page = Number.isInteger(args.page) ? (args.page as number) : 1;
      const perPage = Number.isInteger(args.per_page) ? Math.min(50, args.per_page as number) : 24;
      const { items, total } = await searchProducts({
        q: typeof args.query === 'string' ? args.query : undefined,
        categorySlug: typeof args.category === 'string' ? args.category : undefined,
        page,
        perPage,
      });
      return { products: items.map((p) => productShape(p, call.origin)), total, page, per_page: perPage };
    },
  },
  {
    name: 'get_product',
    title: 'Get a product',
    description: 'One product by slug: price, stock and description. No sign-in needed.',
    inputSchema: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    needs: null,
    run: async (args, call) => ({ product: productShape(await getProductBySlug(str(args, 'slug')), call.origin) }),
  },
  {
    name: 'list_orders',
    title: 'List the customer\'s orders',
    description: 'The customer\'s orders, newest first, with status. Use for "where is my order". `mine` limits it to orders you placed.',
    inputSchema: {
      type: 'object',
      properties: { mine: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    needs: 'read',
    run: async (args, call) => {
      const session = call.session!;
      const limit = Number.isInteger(args.limit) ? Math.min(50, Math.max(1, args.limit as number)) : undefined;
      const orders = await listOrders(session.customer.id, {
        limit,
        ...(args.mine === true ? { placedByAgent: session.agent } : {}),
      });
      return { acting_for: session.email, actor: session.agent, orders: orders.map((o) => orderSummaryShape(o, call.origin)) };
    },
  },
  {
    name: 'get_order',
    title: 'Get an order',
    description: 'One of the customer\'s orders, with its items, shipping address and the card charged.',
    inputSchema: { type: 'object', properties: { order_number: { type: 'integer' } }, required: ['order_number'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    needs: 'read',
    run: async (args, call) => {
      const order = await getOrder(call.session!.customer.id, Number(args.order_number));
      return { order: orderDetailShape(order, call.origin) };
    },
  },
  {
    name: 'add_shipping_address',
    title: 'Add a shipping address',
    description: 'Save a new shipping address on the customer\'s account (needs orders:write). Pass its id as '
      + `${SHIPPING_EXTENSION}.address_id in a checkout. Only a customer's first address becomes the default unless is_default is true.`,
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'A short name such as "Home" or "Cabin".' }, recipient: { type: 'string' }, line1: { type: 'string' }, line2: { type: 'string' },
        city: { type: 'string' }, region: { type: 'string' }, postal_code: { type: 'string' },
        country: { type: 'string', description: 'Two-letter country code.' }, phone: { type: 'string' }, is_default: { type: 'boolean' },
      },
      required: ['label', 'recipient', 'line1', 'city', 'region', 'postal_code', 'country'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    needs: 'write',
    run: async (args, call) => {
      const address = await upsertAddress(call.session!.customer.id, addressFromBody(args), { defaultIfFirst: true });
      return { address: addressShape(address) };
    },
  },
  {
    name: 'create_checkout',
    title: 'Create a checkout (UCP)',
    description: 'Start a UCP checkout for the customer with these products. It is its own basket: it neither reads nor '
      + 'changes the customer\'s website cart. The result lists totals in cents, the saved cards (payment.instruments) and '
      + `addresses (${SHIPPING_EXTENSION}.available), status, and messages saying what to do next. Nothing is charged until complete_checkout.`,
    inputSchema: { type: 'object', properties: { meta: META_SCHEMA, checkout: CHECKOUT_SCHEMA }, required: ['checkout'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    needs: 'read',
    run: async (args, call) => createCheckout(ucpContext(call), checkoutArg(args)),
  },
  {
    name: 'get_checkout',
    title: 'Get a checkout (UCP)',
    description: 'The checkout as it stands. While status is complete_in_progress the customer is approving on their phone: '
      + 'call this again after the seconds the message says, until it is completed (with `order`) or canceled.',
    inputSchema: { type: 'object', properties: { meta: META_SCHEMA, id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    needs: 'read',
    run: async (args, call) => getCheckout(ucpContext(call), str(args, 'id')),
  },
  {
    name: 'update_checkout',
    title: 'Update a checkout (UCP)',
    description: 'Replace the checkout\'s line items, card or address. Anything left out goes back to its default.',
    inputSchema: {
      type: 'object',
      properties: { meta: META_SCHEMA, id: { type: 'string' }, checkout: CHECKOUT_SCHEMA },
      required: ['id', 'checkout'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    needs: 'read',
    run: async (args, call) => updateCheckout(ucpContext(call), str(args, 'id'), checkoutArg(args)),
  },
  {
    name: 'complete_checkout',
    title: 'Complete a checkout (UCP): buy it',
    description: 'Place the order, charging the selected saved card. Only when status is ready_for_complete, and only after '
      + 'the customer has confirmed the items, address, card and total. Not undoable. If you may not buy on your own, the '
      + 'customer approves this purchase in the Northbound app: status becomes complete_in_progress with a code — show it '
      + 'to them — and get_checkout reports completed or canceled once they answer.',
    inputSchema: {
      type: 'object',
      properties: {
        meta: { ...META_SCHEMA, required: ['idempotency-key'] },
        id: { type: 'string' },
        checkout: { type: 'object', description: 'Not needed: Northbound charges the card the checkout already selected.' },
      },
      required: ['meta', 'id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    needs: 'read',
    run: async (args, call) => {
      const meta = args.meta as Record<string, unknown> | undefined;
      const key = meta?.['idempotency-key'];
      if (typeof key !== 'string' || !key) throw new UcpInputError('meta["idempotency-key"] is required: a fresh UUID for this attempt');
      const result = await completeCheckout(ucpContext(call), str(args, 'id'), key);
      if (result.forbidden) throw new HttpRefusal(insufficientScope(call.request, 'write', call.scheme!, mcpMetadataUrl(call.request)));
      return result.checkout;
    },
  },
  {
    name: 'cancel_checkout',
    title: 'Cancel a checkout (UCP)',
    description: 'Abandon a checkout that has not been completed. Nothing is charged.',
    inputSchema: { type: 'object', properties: { meta: META_SCHEMA, id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    needs: 'read',
    run: async (args, call) => cancelCheckout(ucpContext(call), str(args, 'id')),
  },
];

const INSTRUCTIONS = `Northbound is an outdoor-gear store. Northbound charges the card saved on the customer's account itself: never ask for card details, and use no wallet of your own.
To buy: search_products, confirm the products with the customer, create_checkout with their slugs, then read the checkout back to them (items, address, card, total) and get their go-ahead before complete_checkout.
If the checkout status is requires_escalation, send the customer to continue_url (to add an address or card) and get_checkout again afterwards.
If complete_checkout returns complete_in_progress, the customer is approving on their phone: show them the code from the message, and call get_checkout every few seconds until it is completed (tell them the order number) or canceled (nothing was bought).`;

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'cache-control': 'no-store' } });
}

function rpcError(id: JsonRpcId, code: number, message: string, status = 200): Response {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
}

function toolResult(id: JsonRpcId, value: unknown, isError = false): Response {
  return rpcResult(id, {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
    ...(isError ? { isError: true } : {}),
  });
}

/** One JSON-RPC message in, one response out. */
export function handleMcp(request: Request): Promise<Response> {
  return withProtocolLog(request, async () => {
    // Streamable HTTP: a server MUST check Origin, so a web page can't drive it from a browser.
    const origin = request.headers.get('origin');
    if (origin && origin !== publicOrigin(request)) return rpcError(null, -32000, 'Origin not allowed', 403);

    let message: unknown;
    try {
      message = await request.json();
    } catch {
      return rpcError(null, -32700, 'Parse error: the body must be one JSON-RPC message', 400);
    }
    if (Array.isArray(message)) return rpcError(null, -32600, 'Batches are not supported: send one message per request', 400);
    const msg = message as { jsonrpc?: unknown; id?: JsonRpcId; method?: unknown; params?: Record<string, unknown> } | null;
    if (!msg || msg.jsonrpc !== '2.0') return rpcError(null, -32600, 'Invalid request', 400);

    // Notifications and responses need no answer.
    if (msg.id === undefined || typeof msg.method !== 'string') return new Response(null, { status: 202 });
    const id = msg.id;

    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params?.protocolVersion;
        return rpcResult(id, {
          protocolVersion: typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'northbound', title: 'Northbound', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, {
          tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })),
        });
      case 'tools/call':
        return callTool(request, id, msg.params ?? {});
      default:
        return rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  });
}

async function callTool(request: Request, id: JsonRpcId, params: Record<string, unknown>): Promise<Response> {
  const tool = TOOLS.find((t) => t.name === params.name);
  if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
  const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;

  const call: Call = { request, origin: publicOrigin(request) };
  if (tool.needs) {
    const metadataUrl = mcpMetadataUrl(request);
    const auth = await authenticateAgent(request, tool.needs, { audience: mcpResource(request), metadataUrl });
    if (auth.response) return auth.response;
    if (!allows(auth.session.scopes, tool.needs)) return insufficientScope(request, tool.needs, auth.scheme, metadataUrl);
    call.session = auth.session;
    call.scheme = auth.scheme;
  }

  try {
    return toolResult(id, await tool.run(args, call));
  } catch (error) {
    if (error instanceof HttpRefusal) return error.response;
    if (error instanceof UcpInputError) return toolResult(id, { error: 'invalid', error_description: error.message }, true);
    if (error instanceof ServiceError) return toolResult(id, { error: error.code, error_description: error.message }, true);
    throw error;
  }
}
