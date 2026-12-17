import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import * as schema from '@/db/schema';
import { withTestDb, seedMinimal, type TestDb } from './harness';

/**
 * The MCP server, from the outside: JSON-RPC over one POST, the UCP checkout tools, and the
 * phone approval for an assistant that may not buy on its own.
 *
 * Token verification is mocked (it has its own suite), but the audience it is asked for is
 * recorded: the MCP server must accept only tokens for its own URL. Descope's CIBA endpoints
 * are faked at fetch, so the store's approval client runs for real.
 */

const ORIGIN = 'https://northbound.camp';
const MCP_URL = `${ORIGIN}/api/ucp/mcp`;
const DISCOVERY = 'https://auth.northbound.camp/v1/apps/P1/.well-known/openid-configuration';
const ISSUER = 'https://auth.northbound.camp/v1/apps/P1';

let tdb: TestDb;
let ids: Awaited<ReturnType<typeof seedMinimal>>;

/** Which customer and scopes the tokens stand for, and the audiences they were checked against. */
const auth = { customerId: 0, scopes: [] as string[], audiences: [] as Array<string | undefined> };

vi.mock('@/db/client', () => ({
  get db() {
    return (globalThis as { __testDb?: unknown }).__testDb;
  },
}));

vi.mock('@/lib/agentSession/descope', () => ({
  resolveAgentToken: async () => null,
  inspectAgentToken: async (token: string, options: { audience?: string } = {}) => {
    auth.audiences.push(options.audience);
    // `mcp-token` is a token for the MCP server's URL; `site-token` is one for the site.
    const audience = token === 'mcp-token' ? MCP_URL : token === 'site-token' ? ORIGIN : token === 'other-agent' ? MCP_URL : null;
    if (!audience || audience !== (options.audience ?? ORIGIN)) return { session: null, reason: 'wrong audience' };
    const [customer] = await tdb.db.select().from(schema.customers).where(eq(schema.customers.id, auth.customerId));
    return { session: { customer, agent: token === 'other-agent' ? 'some-other-agent' : 'muse', email: customer.email, scopes: auth.scopes } };
  },
  descopeIssuer: async () => ISSUER,
}));

// ---- a fake Descope, for the phone approval ---------------------------------------------------

let signingKey: CryptoKey;
let publicJwk: JWK;
const descope = { answer: 'pending' as 'pending' | 'denied' | { approve: Record<string, unknown> }, authorize: [] as URLSearchParams[] };

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey as CryptoKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
});

async function fakeDescope(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : init?.body?.toString() ?? '');
  if (url === DISCOVERY) {
    return Response.json({
      issuer: ISSUER, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`,
      backchannel_authentication_endpoint: `${ISSUER}/bc-authorize`,
    });
  }
  if (url === `${ISSUER}/jwks`) return Response.json({ keys: [publicJwk] });
  if (url === `${ISSUER}/bc-authorize`) {
    descope.authorize.push(form);
    return Response.json({ auth_req_id: 'req-1', expires_in: 120, interval: 5 });
  }
  if (url === `${ISSUER}/token`) {
    const answer = descope.answer;
    if (typeof answer === 'object') {
      const token = await new SignJWT(answer.approve).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(ISSUER).setIssuedAt().setExpirationTime('10m').sign(signingKey);
      return Response.json({ access_token: token, token_type: 'Bearer' });
    }
    return Response.json({ error: answer === 'denied' ? 'access_denied' : 'authorization_pending' }, { status: 400 });
  }
  throw new Error(`unexpected fetch to ${url}`);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-16T12:00:00Z'));
  tdb = await withTestDb();
  ids = await seedMinimal(tdb);
  (globalThis as { __testDb?: unknown }).__testDb = tdb.db;
  Object.assign(auth, { customerId: ids.alice, scopes: ['orders:read'], audiences: [] });
  Object.assign(descope, { answer: 'pending', authorize: [] });
  vi.stubGlobal('fetch', vi.fn(fakeDescope));
  process.env.DESCOPE_DISCOVERY_URL = DISCOVERY;
  process.env.CIBA_CLIENT_ID = 'store-ciba-client';
  process.env.CIBA_CLIENT_SECRET = 'shh';
  (await import('@/lib/agentSession/ciba')).resetCibaCache();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await tdb.close();
  for (const name of ['DESCOPE_DISCOVERY_URL', 'CIBA_CLIENT_ID', 'CIBA_CLIENT_SECRET']) delete process.env[name];
});

// ---- helpers ----------------------------------------------------------------------------------

let nextId = 1;

async function rpc(method: string, params?: Record<string, unknown>, opts: { token?: string | null; headers?: Record<string, string> } = {}) {
  const { POST } = await import('@/app/api/ucp/mcp/route');
  const headers = new Headers({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...opts.headers });
  const token = opts.token === undefined ? 'mcp-token' : opts.token;
  if (token) headers.set('authorization', `Bearer ${token}`);
  const res = await POST(new Request(MCP_URL, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) }),
  }));
  const text = await res.text();
  return { res, body: text ? JSON.parse(text) : null };
}

async function tool(name: string, args: Record<string, unknown> = {}, opts: { token?: string | null } = {}) {
  const { res, body } = await rpc('tools/call', { name, arguments: args }, opts);
  return { res, result: body?.result, checkout: body?.result?.structuredContent, error: body?.error };
}

const META = { 'ucp-agent': { profile: 'https://muse.example/ucp' } };

function mugAndPack() {
  return { line_items: [{ item: { id: 'trail-mug' }, quantity: 2 }, { item: { id: 'cascade-45l' }, quantity: 1 }] };
}

async function create(checkout = mugAndPack()) {
  const { checkout: created } = await tool('create_checkout', { meta: META, checkout });
  return created;
}

async function complete(id: string, key = crypto.randomUUID()) {
  return tool('complete_checkout', { meta: { ...META, 'idempotency-key': key }, id });
}

function later(seconds: number) {
  vi.setSystemTime(new Date(Date.now() + seconds * 1000));
}

async function ordersFor(customerId: number) {
  return tdb.db.select().from(schema.orders).where(eq(schema.orders.customerId, customerId));
}

async function cartLines(customerId: number) {
  const { getCart } = await import('@/lib/services/cart');
  return (await getCart({ customerId })).items.map(({ slug, quantity }) => ({ slug, quantity }));
}

// ---- the protocol -----------------------------------------------------------------------------

describe('MCP over Streamable HTTP', () => {
  it('initializes and lists the tools without a token', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'muse', version: '1' } }, { token: null });
    expect(init.res.status).toBe(200);
    expect(init.res.headers.get('content-type')).toContain('application/json');
    expect(init.body.result.protocolVersion).toBe('2025-06-18');
    expect(init.body.result.capabilities.tools).toBeDefined();

    const list = await rpc('tools/list', {}, { token: null });
    expect(list.body.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'add_shipping_address', 'cancel_checkout', 'complete_checkout', 'create_checkout', 'get_checkout', 'get_order',
      'get_product', 'list_orders', 'search_products', 'update_checkout',
    ]);
  });

  it('answers a notification with 202 and nothing else', async () => {
    const { POST } = await import('@/app/api/ucp/mcp/route');
    const res = await POST(new Request(MCP_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }));
    expect(res.status).toBe(202);
  });

  it('refuses a request from a web page on another origin', async () => {
    const { res } = await rpc('tools/list', {}, { headers: { origin: 'https://evil.example' } });
    expect(res.status).toBe(403);
  });

  it('lets anyone search the catalog', async () => {
    const { result } = await tool('search_products', { query: 'mug' }, { token: null });
    expect(result.structuredContent.products.map((p: { slug: string }) => p.slug)).toEqual(['trail-mug']);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it('asks a tokenless caller to sign in, pointing at the MCP server\'s own metadata', async () => {
    const { res } = await tool('list_orders', {}, { token: null });
    expect(res.status).toBe(401);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/ucp/mcp"`);
    expect(challenge).toContain('scope="orders:read"');
  });

  it('accepts only tokens for its own URL, not the site\'s', async () => {
    const site = await tool('list_orders', {}, { token: 'site-token' });
    expect(site.res.status).toBe(401);
    expect(auth.audiences).toEqual([MCP_URL]);

    const mcp = await tool('list_orders', {});
    expect(mcp.res.status).toBe(200);
  });
});

// ---- UCP checkout -----------------------------------------------------------------------------

describe('UCP checkout', () => {
  it('builds a checkout of its own, priced in cents, without touching the cart', async () => {
    const checkout = await create();

    expect(checkout.id).toMatch(/^chk_/);
    expect(checkout.status).toBe('ready_for_complete');
    expect(checkout.currency).toBe('USD');
    expect(checkout.ucp.version).toBe('2026-08-25');
    expect(checkout.line_items.map((l: { item: { id: string }; quantity: number }) => [l.item.id, l.quantity]))
      .toEqual([['trail-mug', 2], ['cascade-45l', 1]]);
    expect(checkout.totals).toEqual([
      { type: 'subtotal', amount: 45600 },
      { type: 'fulfillment', amount: 0, display_text: 'Free shipping' },
      { type: 'tax', amount: 3876 },
      { type: 'total', amount: 49476 },
    ]);
    expect(checkout.payment.instruments).toEqual([expect.objectContaining({
      handler_id: 'camp.northbound.saved_card', type: 'card', selected: true,
      display: expect.objectContaining({ brand: 'visa', last_digits: '4242' }),
    })]);
    expect(checkout['camp.northbound.shipping'].address.city).toBe('Portland');
    expect(checkout.buyer.email).toBe('alice@example.com');
    expect(await cartLines(ids.alice)).toEqual([]);
  });

  it('says which item it does not know, and stays incomplete', async () => {
    const checkout = await create({ line_items: [{ item: { id: 'no-such-thing' }, quantity: 1 }] });

    expect(checkout.status).toBe('incomplete');
    expect(checkout.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', code: 'item_unavailable', path: '$.line_items[0]' }),
    ]));
  });

  it('escalates to the customer when they have no saved card', async () => {
    await tdb.db.delete(schema.paymentMethods).where(eq(schema.paymentMethods.customerId, ids.alice));

    const checkout = await create();

    expect(checkout.status).toBe('requires_escalation');
    expect(checkout.continue_url).toBe(`${ORIGIN}/account/payment-methods`);
    expect(checkout.messages).toEqual([expect.objectContaining({ code: 'missing_payment_method', severity: 'requires_buyer_input' })]);
  });

  it('replaces the line items on update', async () => {
    const { id } = await create();

    const { checkout } = await tool('update_checkout', { meta: META, id, checkout: { line_items: [{ item: { id: 'trail-mug' }, quantity: 1 }] } });

    expect(checkout.line_items).toHaveLength(1);
    expect(checkout.totals.at(-1)).toEqual({ type: 'total', amount: 1800 + 895 + 153 });
  });

  it('places the order at once with orders:write, and leaves the website cart alone', async () => {
    auth.scopes = ['orders:write'];
    const { addToCart } = await import('@/lib/services/cart');
    await addToCart({ customerId: ids.alice }, ids.productIds[1], 1);
    const { id } = await create();
    const key = crypto.randomUUID();

    const { checkout } = await complete(id, key);

    expect(checkout.status).toBe('completed');
    expect(checkout.order.permalink_url).toBe(`${ORIGIN}/orders/${checkout.order.id}`);
    const orders = await ordersFor(ids.alice);
    expect(orders).toHaveLength(1);
    expect(orders[0].totalCents).toBe(49476);
    expect(orders[0].placedByAgent).toBe('muse');
    expect(await cartLines(ids.alice)).toEqual([{ slug: 'ridgeline-shell', quantity: 1 }]);
    expect(descope.authorize).toHaveLength(0);

    // A retry is the same purchase, not a second one.
    const again = await complete(id, key);
    expect(again.checkout.order.id).toBe(checkout.order.id);
    expect(await ordersFor(ids.alice)).toHaveLength(1);
  });

  it('needs an idempotency key to complete', async () => {
    const { id } = await create();

    const { result } = await tool('complete_checkout', { meta: META, id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error_description).toContain('idempotency-key');
  });

  it('charges nothing when the price moved since the assistant last saw it', async () => {
    auth.scopes = ['orders:write'];
    const { id } = await create();
    await tdb.db.update(schema.products).set({ priceCents: 2000 }).where(eq(schema.products.slug, 'trail-mug'));

    const first = await complete(id);
    expect(first.checkout.status).toBe('ready_for_complete');
    expect(first.checkout.messages).toEqual([expect.objectContaining({ code: 'price_changed' })]);
    expect(await ordersFor(ids.alice)).toHaveLength(0);

    const second = await complete(id);
    expect(second.checkout.status).toBe('completed');
  });

  it('is not found for another assistant', async () => {
    const { id } = await create();

    const { result } = await tool('get_checkout', { meta: META, id }, { token: 'other-agent' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toBe('not_found');
  });

  it('cancels an open checkout', async () => {
    const { id } = await create();

    const { checkout } = await tool('cancel_checkout', { meta: { ...META, 'idempotency-key': crypto.randomUUID() }, id });

    expect(checkout.status).toBe('canceled');
    expect((await complete(id)).checkout.status).toBe('canceled');
    expect(await ordersFor(ids.alice)).toHaveLength(0);
  });
});

describe('UCP checkout approved on the customer\'s phone', () => {
  it('goes to complete_in_progress with a code, then completed once the customer approves', async () => {
    const { id } = await create();

    const { checkout: waiting } = await complete(id);

    expect(waiting.status).toBe('complete_in_progress');
    expect(waiting.order).toBeUndefined();
    const code = waiting['camp.northbound.approval'].code;
    expect(code).toMatch(/^[A-Z2-9]{6}$/);
    expect(waiting.messages[0]).toEqual(expect.objectContaining({ type: 'info', code: 'buyer_approval_pending' }));
    expect(descope.authorize[0].get('binding_message')).toBe(`Buy 2 × Trail Enamel Mug, Cascade 45L Expedition Pack for $494.76. Code ${code}`);
    expect(descope.authorize[0].get('login_hint')).toBe('alice@example.com');

    const early = await tool('get_checkout', { meta: META, id });
    expect(early.checkout.status).toBe('complete_in_progress');

    descope.answer = { approve: { sub: 'U-alice', email: 'alice@example.com' } };
    later(5);
    const { checkout: done } = await tool('get_checkout', { meta: META, id });

    expect(done.status).toBe('completed');
    const orders = await ordersFor(ids.alice);
    expect(orders).toHaveLength(1);
    expect(String(orders[0].orderNumber)).toBe(done.order.id);
    expect(orders[0].placedByAgent).toBe('muse');
    expect(await cartLines(ids.alice)).toEqual([]);
  });

  it('is canceled when the customer declines', async () => {
    const { id } = await create();
    await complete(id);
    descope.answer = 'denied';

    later(5);
    const { checkout } = await tool('get_checkout', { meta: META, id });

    expect(checkout.status).toBe('canceled');
    expect(checkout.messages).toEqual([expect.objectContaining({ code: 'buyer_declined', severity: 'unrecoverable' })]);
    expect(await ordersFor(ids.alice)).toHaveLength(0);
  });

  it('cannot be canceled while the customer is deciding', async () => {
    const { id } = await create();
    await complete(id);

    const { checkout } = await tool('cancel_checkout', { meta: { ...META, 'idempotency-key': crypto.randomUUID() }, id });

    expect(checkout.status).toBe('complete_in_progress');
    expect(checkout.messages).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'complete_in_progress' })]));
  });

  it('asks for orders:write when the store cannot ask the customer', async () => {
    delete process.env.CIBA_CLIENT_ID;
    const { id } = await create();

    const { res } = await complete(id);

    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('scope="orders:write"');
    expect(await ordersFor(ids.alice)).toHaveLength(0);
  });
});

// ---- discovery --------------------------------------------------------------------------------

describe('discovery', () => {
  it('publishes a UCP profile naming the MCP server and the saved-card handler', async () => {
    const { GET } = await import('@/app/.well-known/ucp/route');
    const { ucp } = await (await GET(new Request(`${ORIGIN}/.well-known/ucp`))).json();

    expect(ucp.version).toBe('2026-08-25');
    expect(ucp.services['dev.ucp.shopping']).toEqual([expect.objectContaining({ transport: 'mcp', endpoint: MCP_URL })]);
    expect(Object.keys(ucp.capabilities)).toEqual(['dev.ucp.shopping.checkout']);
    expect(Object.keys(ucp.payment_handlers)).toEqual(['camp.northbound.saved_card']);
  });

  it('describes the MCP server as its own resource', async () => {
    const { GET } = await import('@/app/.well-known/oauth-protected-resource/api/ucp/mcp/route');
    const doc = await (await GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/ucp/mcp`))).json();

    expect(doc.resource).toBe(MCP_URL);
    expect(doc.authorization_servers).toEqual([ISSUER]);
  });

  it('advertises only the MCP server in poppy.json', async () => {
    const { GET } = await import('@/app/.well-known/poppy.json/route');
    const doc = await (await GET(new Request(`${ORIGIN}/.well-known/poppy.json`))).json();

    expect(doc.apis).toEqual([expect.objectContaining({ type: 'mcp', url: MCP_URL })]);
  });
});

describe('adding a shipping address', () => {
  const address = { label: 'Cabin', recipient: 'Alice Chen', line1: '9 Summit Rd', city: 'Bend', region: 'OR', postal_code: '97701', country: 'US' };

  it('needs orders:write', async () => {
    const { res } = await tool('add_shipping_address', address);
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('scope="orders:write"');
  });

  it('saves it, and a checkout can ship there', async () => {
    auth.scopes = ['orders:write'];
    const { result } = await tool('add_shipping_address', address);
    const saved = result.structuredContent.address;
    expect(saved.city).toBe('Bend');

    const checkout = await create({ ...mugAndPack(), 'camp.northbound.shipping': { address_id: saved.id } } as ReturnType<typeof mugAndPack>);
    expect(checkout['camp.northbound.shipping'].address.city).toBe('Bend');
  });
});
