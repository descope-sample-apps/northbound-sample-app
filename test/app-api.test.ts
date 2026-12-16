import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { generateKeyPair, exportJWK, SignJWT, type CryptoKey as JoseKey } from 'jose';
import { eq } from 'drizzle-orm';
import { withTestDb, seedMinimal, type TestDb } from './harness';
import { addresses, orders, paymentMethods, products } from '@/db/schema';

let tdb: TestDb;

vi.mock('@/db/client', () => ({
  get db() {
    return (globalThis as { __testDb?: unknown }).__testDb;
  },
}));

const ALICE = 82731;
const CAROL = 44102;
const BASE = 'https://api.descope.test';
const ISSUER = `${BASE}/P1`;
const JWKS = `${BASE}/P1/.well-known/jwks.json`;
const ORIGIN = 'https://shop.test';

let signingKey: JoseKey;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  tdb = await withTestDb();
  await seedMinimal(tdb);
  (globalThis as { __testDb?: unknown }).__testDb = tdb.db;
  process.env.DESCOPE_BASE_URL = BASE;
  process.env.DESCOPE_PROJECT_ID = 'P1';

  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === JWKS) return Response.json({ keys: [publicJwk] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { resetAppSessionCache } = await import('@/lib/appSession/descope');
  resetAppSessionCache();
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  delete process.env.DESCOPE_BASE_URL;
  delete process.env.DESCOPE_PROJECT_ID;
  await tdb.close();
});

function token(claims: Record<string, unknown> = {}) {
  return new SignJWT({ email: 'alice@example.com', drn: 'DS', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(typeof claims.iss === 'string' ? claims.iss : ISSUER)
    .setSubject('U1')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(signingKey);
}

async function post(path: string, body: unknown, bearer?: string): Promise<Request> {
  return new Request(`${ORIGIN}/api/app/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function get(path: string, bearer?: string): Promise<Request> {
  return new Request(`${ORIGIN}/api/app/v1${path}`, {
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  });
}

const noContext = { params: Promise.resolve({}) };
const orderContext = (orderNumber: string) => ({ params: Promise.resolve({ orderNumber }) });

async function seedOrders() {
  const now = new Date();
  const [address] = await tdb.db.select().from(addresses).where(eq(addresses.customerId, ALICE));
  const [card] = await tdb.db.select().from(paymentMethods).where(eq(paymentMethods.customerId, ALICE));
  const order = (customerId: number, orderNumber: number, placedByAgent: string | null, placedAt: Date) => ({
    customerId, orderNumber, status: 'placed' as const,
    subtotalCents: 65000, shippingCents: 0, taxCents: 0, totalCents: 65000,
    shippingAddressId: address.id, paymentMethodId: card.id, placedAt, placedByAgent,
  });
  await tdb.db.insert(orders).values([
    order(ALICE, 1001, null, new Date(now.getTime() - 60_000)),
    order(ALICE, 1002, 'agent-1', now),
    order(CAROL, 2001, null, now),
  ]);
}

describe('the customer app API', () => {
  it("serves the signed-in customer's orders, newest first, with placed_by_agent", async () => {
    await seedOrders();
    const { GET } = await import('@/app/api/app/v1/orders/route');
    const res = await GET(await get('/orders', await token()), noContext);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.orders.map((o: { order_number: number }) => o.order_number)).toEqual([1002, 1001]);
    expect(body.orders[0].placed_by_agent).toBe('agent-1');
    expect(body.orders[1].placed_by_agent).toBeNull();
  });

  it('serves one order', async () => {
    await seedOrders();
    const { GET } = await import('@/app/api/app/v1/orders/[orderNumber]/route');
    const res = await GET(await get('/orders/1002', await token()), orderContext('1002'));
    expect(res.status).toBe(200);
    expect((await res.json()).order.order_number).toBe(1002);
  });

  it("404s an order that isn't a number or isn't theirs", async () => {
    await seedOrders();
    const { GET } = await import('@/app/api/app/v1/orders/[orderNumber]/route');
    expect((await GET(await get('/orders/abc', await token()), orderContext('abc'))).status).toBe(404);
    expect((await GET(await get('/orders/2001', await token()), orderContext('2001'))).status).toBe(404);
  });

  it('serves assistants with plain-English permissions', async () => {
    const { recordAgentVisit } = await import('@/lib/agentSession/knownAgents');
    await recordAgentVisit(ALICE, 'agent-1', ['orders:read']);
    const { GET } = await import('@/app/api/app/v1/assistants/route');
    const res = await GET(await get('/assistants', await token()), noContext);
    const body = await res.json();
    expect(body.assistants).toHaveLength(1);
    expect(body.assistants[0].id).toBe('agent-1');
    expect(body.assistants[0].allowed[0]).not.toBe('orders:read');
    expect(typeof body.assistants[0].last_seen_at).toBe('string');
    expect(body.assistants[0].orders_placed).toBe(0);
  });

  it('serves who is signed in, and the categories', async () => {
    const me = (await import('@/app/api/app/v1/me/route')).GET;
    expect(await (await me(await get('/me', await token()), noContext)).json())
      .toMatchObject({ name: 'Alice Chen', email: 'alice@example.com', email_verified: expect.any(Boolean) });
    expect(Date.parse((await (await me(await get('/me', await token()), noContext)).json()).customer_since)).not.toBeNaN();
    const categories = (await import('@/app/api/app/v1/categories/route')).GET;
    const body = await (await categories()).json();
    expect(body.categories[0]).toHaveProperty('slug');
  });

  it('refuses agent tokens on every route', async () => {
    const agent = await token({ act: { sub: 'agent-1' }, scope: 'openid orders:write' });
    for (const [path, mod, ctx] of [
      ['/me', '@/app/api/app/v1/me/route', noContext],
      ['/orders', '@/app/api/app/v1/orders/route', noContext],
      ['/orders/1002', '@/app/api/app/v1/orders/[orderNumber]/route', orderContext('1002')],
      ['/assistants', '@/app/api/app/v1/assistants/route', noContext],
      ['/cart', '@/app/api/app/v1/cart/route', noContext],
      ['/addresses', '@/app/api/app/v1/addresses/route', noContext],
      ['/payment-methods', '@/app/api/app/v1/payment-methods/route', noContext],
    ] as const) {
      const { GET } = await import(mod);
      expect((await GET(await get(path, agent), ctx)).status).toBe(401);
    }
  });

  it('serves the categories without signing in, as the website does', async () => {
    const { GET } = await import('@/app/api/app/v1/categories/route');
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).categories[0]).toHaveProperty('slug');
  });

  it('changes the name, as the website account page does', async () => {
    const { PATCH, GET } = await import('@/app/api/app/v1/me/route');
    const t = await token();
    const req = new Request(`${ORIGIN}/api/app/v1/me`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` },
      body: JSON.stringify({ name: '  Alice Q. Chen ' }),
    });
    const res = await PATCH(req, noContext);
    expect(res.status).toBe(200);
    expect((await res.json()).name).toBe('Alice Q. Chen');
    expect((await (await GET(await get('/me', t), noContext)).json()).name).toBe('Alice Q. Chen');

    const blank = new Request(`${ORIGIN}/api/app/v1/me`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` },
      body: JSON.stringify({ name: '   ' }),
    });
    expect((await PATCH(blank, noContext)).status).toBe(400);
    const agent = await token({ act: { sub: 'agent-1' }, scope: 'orders:write' });
    const asAgent = new Request(`${ORIGIN}/api/app/v1/me`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${agent}` },
      body: JSON.stringify({ name: 'Mallory' }),
    });
    expect((await PATCH(asAgent, noContext)).status).toBe(401);
  });

  it('serves saved addresses and payment methods, never more of a card than the website shows', async () => {
    const addresses = (await import('@/app/api/app/v1/addresses/route')).GET;
    const cards = (await import('@/app/api/app/v1/payment-methods/route')).GET;
    const t = await token();
    const a = (await (await addresses(await get('/addresses', t), noContext)).json()).addresses;
    expect(a.length).toBeGreaterThan(0);
    expect(a[0]).toMatchObject({ recipient: expect.any(String), line1: expect.any(String), postal_code: expect.any(String) });
    const c = (await (await cards(await get('/payment-methods', t), noContext)).json()).payment_methods;
    expect(c.length).toBeGreaterThan(0);
    expect(Object.keys(c[0]).sort()).toEqual(['brand', 'exp_month', 'exp_year', 'holder_name', 'id', 'is_default', 'last4']);
  });

  it("serves the customer's cart, empty to start", async () => {
    const { GET } = await import('@/app/api/app/v1/cart/route');
    const res = await GET(await get('/cart', await token()), noContext);
    expect(res.status).toBe(200);
    const { cart } = await res.json();
    expect(cart.items).toEqual([]);
    expect(cart.subtotal_cents).toBe(0);
  });

  it('sets how many of a product the cart holds, and 0 removes it', async () => {
    const { POST } = await import('@/app/api/app/v1/cart/items/route');
    const t = await token();
    const res = await POST(await post('/cart/items', { slug: 'trail-mug', quantity: 2 }, t), noContext);
    expect(res.status).toBe(200);
    let { cart } = await res.json();
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0]).toMatchObject({ slug: 'trail-mug', quantity: 2 });
    expect(cart.total_cents).toBeGreaterThan(0);

    ({ cart } = await (await POST(await post('/cart/items', { slug: 'trail-mug', quantity: 1 }, t), noContext)).json());
    expect(cart.items[0].quantity).toBe(1);

    ({ cart } = await (await POST(await post('/cart/items', { slug: 'trail-mug', quantity: 0 }, t), noContext)).json());
    expect(cart.items).toEqual([]);
  });

  describe('on a custom domain', () => {
    // Descope names the custom domain as the issuer, not DESCOPE_BASE_URL.
    async function meWithPublishedIssuer(published: string, tokenIssuer: string) {
      const discovery = `https://auth.shop.test/discovery-${Math.random()}`;
      const fetchKeys = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === discovery) return Response.json({ issuer: published, jwks_uri: JWKS });
        return fetchKeys(input);
      }) as typeof fetch;
      process.env.DESCOPE_DISCOVERY_URL = discovery;
      const { resetAgentSessionCache } = await import('@/lib/agentSession/descope');
      resetAgentSessionCache();
      try {
        const { GET } = await import('@/app/api/app/v1/me/route');
        return await GET(await get('/me', await token({ iss: tokenIssuer })), noContext);
      } finally {
        delete process.env.DESCOPE_DISCOVERY_URL;
      }
    }

    it('accepts the issuer Descope publishes for this project', async () => {
      const issuer = 'https://auth.shop.test/v1/apps/P1';
      expect((await meWithPublishedIssuer(issuer, issuer)).status).toBe(200);
    });

    it("refuses a published issuer that names another project", async () => {
      const issuer = 'https://auth.shop.test/v1/apps/P2';
      expect((await meWithPublishedIssuer(issuer, issuer)).status).toBe(401);
    });
  });

  it('leaves the requested quantity when the same set arrives twice at once', async () => {
    const { POST } = await import('@/app/api/app/v1/cart/items/route');
    const t = await token();
    const results = await Promise.all([
      POST(await post('/cart/items', { slug: 'trail-mug', quantity: 2 }, t), noContext),
      POST(await post('/cart/items', { slug: 'trail-mug', quantity: 2 }, t), noContext),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const { cart } = await results[1].json();
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0].quantity).toBe(2);
  });

  it('removes a product that was taken off sale after it went in the cart', async () => {
    const { POST } = await import('@/app/api/app/v1/cart/items/route');
    const t = await token();
    await POST(await post('/cart/items', { slug: 'trail-mug', quantity: 1 }, t), noContext);
    await tdb.db.update(products).set({ isActive: false }).where(eq(products.slug, 'trail-mug'));

    const res = await POST(await post('/cart/items', { slug: 'trail-mug', quantity: 0 }, t), noContext);
    expect(res.status).toBe(200);
    expect((await res.json()).cart.items).toEqual([]);
    // Adding it again is refused: it isn't on sale.
    expect((await POST(await post('/cart/items', { slug: 'trail-mug', quantity: 1 }, t), noContext)).status).toBe(404);
  });

  it('refuses a bad cart change', async () => {
    const { POST } = await import('@/app/api/app/v1/cart/items/route');
    const t = await token();
    expect((await POST(await post('/cart/items', { slug: 'trail-mug', quantity: -1 }, t), noContext)).status).toBe(400);
    expect((await POST(await post('/cart/items', { quantity: 1 }, t), noContext)).status).toBe(400);
    expect((await POST(await post('/cart/items', { slug: 'no-such-thing', quantity: 1 }, t), noContext)).status).toBe(404);
    const agent = await token({ act: { sub: 'agent-1' }, scope: 'orders:write' });
    expect((await POST(await post('/cart/items', { slug: 'trail-mug', quantity: 1 }, agent), noContext)).status).toBe(401);
  });

  it('refuses no token, without pointing anyone at resource metadata', async () => {
    const { GET } = await import('@/app/api/app/v1/orders/route');
    const res = await GET(await get('/orders'), noContext);
    expect(res.status).toBe(401);
    for (const [, value] of res.headers) expect(value).not.toContain('resource_metadata');
  });

  it("says no_account for a verified customer token the store has no account for", async () => {
    const { GET } = await import('@/app/api/app/v1/orders/route');
    const res = await GET(await get('/orders', await token({ email: 'stranger@example.com' })), noContext);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('no_account');
  });

  it('says invalid_token, not no_account, for an agent token whose email has no account', async () => {
    const { GET } = await import('@/app/api/app/v1/orders/route');
    const res = await GET(await get('/orders', await token({ email: 'stranger@example.com', act: { sub: 'a' }, scope: 'openid orders:read' })), noContext);
    expect((await res.json()).error).toBe('invalid_token');
  });

  it('is not advertised to agents', async () => {
    const poppy = (await import('@/app/.well-known/poppy.json/route')).GET;
    const openapi = (await import('@/app/api/agent/v1/openapi.json/route')).GET;
    expect(await (await poppy(new Request(`${ORIGIN}/.well-known/poppy.json`))).text()).not.toContain('/api/app');
    expect(await (await openapi(new Request(`${ORIGIN}/api/agent/v1/openapi.json`))).text()).not.toContain('/api/app');
  });
});
