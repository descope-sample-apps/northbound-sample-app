import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { withTestDb, seedMinimal, type TestDb } from './harness';

/**
 * The agent API, from the outside: what a request with no token gets, what a request with
 * the wrong one gets, and what the right one is allowed to do.
 *
 * resolveAgentToken is mocked rather than exercised — it has its own suite, and verifying
 * a real Descope signature here would make every one of these tests need a network. What
 * is under test is the layer above it: which scope each route demands, which customer the
 * session is bound to, and whether a refusal says enough for an agent to act on it.
 */

const ORIGIN = 'https://northbound.camp';
let tdb: TestDb;
let ids: Awaited<ReturnType<typeof seedMinimal>>;

const resolveAgentToken = vi.fn();

vi.mock('@/db/client', () => ({
  get db() {
    return (globalThis as { __testDb?: unknown }).__testDb;
  },
}));

vi.mock('@/lib/agentSession/descope', () => ({
  resolveAgentToken: (token: string) => resolveAgentToken(token),
  // The routes ask through inspectAgentToken, which is resolveAgentToken plus the reason
  // a refusal happened. These tests are about which scope each route demands, not about
  // what a refusal says, so the reason is a placeholder — test/token-refusal-reasons.test.ts
  // is where it means anything.
  inspectAgentToken: async (token: string) => {
    const session = await resolveAgentToken(token);
    return session ? { session } : { session: null, reason: 'not a token this test accepts' };
  },
  descopeIssuer: async () => 'https://auth.northbound.camp/v1/apps/P1',
}));

beforeEach(async () => {
  tdb = await withTestDb();
  ids = await seedMinimal(tdb);
  (globalThis as { __testDb?: unknown }).__testDb = tdb.db;
  resolveAgentToken.mockReset();
});

afterEach(async () => {
  await tdb.close();
  delete process.env.DESCOPE_ISSUER;
});

/** A resolved session for a customer, carrying exactly these scopes. */
function signedIn(customerId: number, scopes: string[], agent = 'agent-under-test') {
  resolveAgentToken.mockImplementation(async (token: string) => {
    if (token !== 'good-token') return null;
    const [customer] = await tdb.db
      .select()
      .from(schema.customers)
      .where(eq(schema.customers.id, customerId));
    return { customer, agent, email: customer.email, scopes };
  });
}

function request(path: string, init: RequestInit & { token?: string } = {}) {
  const { token, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (rest.body) headers.set('content-type', 'application/json');
  return new Request(`${ORIGIN}${path}`, { ...rest, headers });
}

describe('refusing a request', () => {
  it('answers 401 with where to get a token when none was sent', async () => {
    const { GET } = await import('@/app/api/agent/v1/orders/route');

    const res = await GET(request('/api/agent/v1/orders'), undefined);

    expect(res.status).toBe(401);
    // RFC 9728 section 5.1: the challenge names the metadata, so a client that arrived
    // knowing nothing can find the authorization server from the refusal itself.
    expect(res.headers.get('www-authenticate')).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/agent/v1"`,
    );
  });

  // Poppy 1.0 §7: the tokenless 401's `scope` names what to sign in for, and the agent treats
  // it as insufficient_scope. Without it Muse read the refusal as "this API wants a token"
  // and went no further.
  it('names the scope to sign in for when no token was sent', async () => {
    const { GET, POST } = await import('@/app/api/agent/v1/orders/route');

    const read = await GET(request('/api/agent/v1/orders'), undefined);
    const write = await POST(request('/api/agent/v1/orders', { method: 'POST', body: '{}' }), undefined);

    expect(read.headers.get('www-authenticate')).toContain('scope="orders:read"');
    expect(write.headers.get('www-authenticate')).toContain('scope="orders:write"');
  });

  // Poppy 1.0 §7: "a challenge for each scheme the resource accepts". This API accepts DPoP
  // as well as Bearer, so a tokenless 401 offers both, each complete on its own.
  it('offers a Bearer and a DPoP challenge when no token was sent', async () => {
    const { POST } = await import('@/app/api/agent/v1/orders/route');

    const res = await POST(request('/api/agent/v1/orders', { method: 'POST', body: '{}' }), undefined);
    const header = res.headers.get('www-authenticate') ?? '';

    const dpopAt = header.indexOf('DPoP ');
    expect(header.startsWith('Bearer ')).toBe(true);
    expect(dpopAt).toBeGreaterThan(0);
    const [bearer, dpop] = [header.slice(0, dpopAt), header.slice(dpopAt)];
    for (const part of [bearer, dpop]) {
      expect(part).toContain('scope="orders:write"');
      expect(part).toContain('resource_metadata=');
    }
    expect(dpop).toContain('algs="');
    expect(bearer).not.toContain('algs=');
  });

  it('answers 401 invalid_token for a token the store will not accept', async () => {
    resolveAgentToken.mockResolvedValue(null);
    const { GET } = await import('@/app/api/agent/v1/orders/route');

    const res = await GET(request('/api/agent/v1/orders', { token: 'forged' }), undefined);

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
    // The reason is on the log, not in the body: it would tell whoever holds a forged
    // token exactly which claim to change next.
    expect((await res.json()).error_description).not.toMatch(/claim|customer|issuer/i);
  });

  it('answers 403 naming the scope to ask for when the customer never approved it', async () => {
    signedIn(ids.alice, ['orders:read']);
    const { POST } = await import('@/app/api/agent/v1/orders/route');

    const res = await POST(
      request('/api/agent/v1/orders', { method: 'POST', token: 'good-token', body: '{}' }),
      undefined,
    );

    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
    expect(res.headers.get('www-authenticate')).toContain('scope="orders:write"');
  });

  // Being allowed to spend the customer's money on their saved card is strictly more than
  // being allowed to see what was spent. An assistant that could buy but not read back
  // what it bought would be a trap.
  it('lets orders:write read as well', async () => {
    signedIn(ids.alice, ['orders:write']);
    const { GET } = await import('@/app/api/agent/v1/orders/route');

    const res = await GET(request('/api/agent/v1/orders', { token: 'good-token' }), undefined);

    expect(res.status).toBe(200);
  });

  // The reverse is not true, and must not become true: orders:read is published to
  // customers as `changes: "none"`.
  it('does not let orders:read change the cart', async () => {
    signedIn(ids.alice, ['orders:read']);
    const { POST } = await import('@/app/api/agent/v1/cart/items/route');

    const res = await POST(
      request('/api/agent/v1/cart/items', {
        method: 'POST',
        token: 'good-token',
        body: JSON.stringify({ slug: 'trail-mug', quantity: 1 }),
      }),
      undefined,
    );

    expect(res.status).toBe(403);
  });
});

describe('reading orders', () => {
  it("returns only the token holder's own orders", async () => {
    await placeFor(ids.alice);
    await placeFor(ids.carol);

    signedIn(ids.alice, ['orders:read']);
    const { GET } = await import('@/app/api/agent/v1/orders/route');
    const body = await (await GET(
      request('/api/agent/v1/orders', { token: 'good-token' }),
      undefined,
    )).json();

    expect(body.orders).toHaveLength(1);
    expect(body.acting_for).toBe('alice@example.com');
    expect(body.actor).toBe('agent-under-test');
  });

  // getOrder scopes by customer and answers NOT FOUND rather than FORBIDDEN, because a
  // 403 would confirm the order exists.
  it("answers 404, not 403, for another customer's order", async () => {
    const orderNumber = await placeFor(ids.carol);

    signedIn(ids.alice, ['orders:read']);
    const { GET } = await import('@/app/api/agent/v1/orders/[orderNumber]/route');
    const res = await GET(
      request(`/api/agent/v1/orders/${orderNumber}`, { token: 'good-token' }),
      { params: Promise.resolve({ orderNumber: String(orderNumber) }) },
    );

    expect(res.status).toBe(404);
  });

  it('names what was bought, so "where is my parka" can be answered', async () => {
    const orderNumber = await placeFor(ids.alice);

    signedIn(ids.alice, ['orders:read']);
    const { GET } = await import('@/app/api/agent/v1/orders/[orderNumber]/route');
    const body = await (await GET(
      request(`/api/agent/v1/orders/${orderNumber}`, { token: 'good-token' }),
      { params: Promise.resolve({ orderNumber: String(orderNumber) }) },
    )).json();

    expect(body.order.items[0].name).toBe('Trail Enamel Mug');
    expect(body.order.status).toBe('placed');
    expect(body.order.url).toBe(`${ORIGIN}/orders/${orderNumber}`);
  });
});

describe('the cart', () => {
  // Sets rather than adds, so an agent that retries a timed-out request has said the same
  // thing twice instead of buying twice as much.
  it('sets a quantity rather than adding to it', async () => {
    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/cart/items/route');
    const body = JSON.stringify({ slug: 'trail-mug', quantity: 2 });

    await POST(request('/api/agent/v1/cart/items', { method: 'POST', token: 'good-token', body }), undefined);
    const res = await POST(
      request('/api/agent/v1/cart/items', { method: 'POST', token: 'good-token', body }),
      undefined,
    );

    const cart = (await res.json()).cart;
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0].quantity).toBe(2);
  });

  // The same link the catalog gives, from the same helper, so "what is in my cart" can
  // be a list a customer can open rather than a list of names.
  it('links each line to the product page', async () => {
    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/cart/items/route');
    const body = JSON.stringify({ slug: 'trail-mug', quantity: 1 });

    const res = await POST(
      request('/api/agent/v1/cart/items', { method: 'POST', token: 'good-token', body }),
      undefined,
    );

    const cart = (await res.json()).cart;
    expect(cart.items[0].url).toBe(`${ORIGIN}/product/trail-mug`);
    expect(cart.items[0].url).not.toContain('/products/');
  });

  it('removes the line at quantity 0', async () => {
    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/cart/items/route');
    const send = (quantity: number) => POST(
      request('/api/agent/v1/cart/items', {
        method: 'POST',
        token: 'good-token',
        body: JSON.stringify({ slug: 'trail-mug', quantity }),
      }),
      undefined,
    );

    await send(3);
    const cart = (await (await send(0)).json()).cart;

    expect(cart.items).toEqual([]);
  });

  it('answers 404 for a slug the store does not sell', async () => {
    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/cart/items/route');

    const res = await POST(
      request('/api/agent/v1/cart/items', {
        method: 'POST',
        token: 'good-token',
        body: JSON.stringify({ slug: 'no-such-thing', quantity: 1 }),
      }),
      undefined,
    );

    expect(res.status).toBe(404);
  });
});

describe('addresses and the card link', () => {
  const HOME = {
    label: 'Home', recipient: 'Bob Ferreira', line1: '1 Pine St', city: 'Portland',
    region: 'OR', postal_code: '97201',
  };
  /** A customer with nothing saved: no address, no card, no orders. */
  const DAN = 60117;
  async function newCustomer() {
    await tdb.db.insert(schema.customers).values({
      id: DAN, email: 'dan@example.com', name: 'Dan Okafor', emailVerified: true,
      passwordHash: null, authBackend: 'local', signupOrigin: 'web', passwordSetAt: null,
      createdAt: new Date(),
    });
  }
  const post = (body: unknown) => request('/api/agent/v1/addresses', {
    method: 'POST', token: 'good-token', body: JSON.stringify(body),
  });

  it('adds an address with orders:write, and a first address becomes the default', async () => {
    await newCustomer();
    signedIn(DAN, ['orders:write']);
    const { POST, GET } = await import('@/app/api/agent/v1/addresses/route');
    const res = await POST(post(HOME), undefined);
    expect(res.status).toBe(201);
    const { address } = await res.json();
    expect(address).toMatchObject({ label: 'Home', postal_code: '97201', country: 'US', is_default: true });

    const list = await (await GET(request('/api/agent/v1/addresses', { token: 'good-token' }), undefined)).json();
    expect(list.addresses.map((a: { id: number }) => a.id)).toEqual([address.id]);
  });

  it('does not make a second address the default unless asked', async () => {
    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/addresses/route');
    const { address } = await (await POST(post(HOME), undefined)).json();
    expect(address.is_default).toBe(false);
  });

  it('makes the first address the default even when the request says otherwise', async () => {
    // Honouring is_default: false here would leave the customer with no default at all,
    // and placeOrder without an address_id has nothing to fall back to.
    await newCustomer();
    signedIn(DAN, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/addresses/route');
    const { address } = await (await POST(post({ ...HOME, is_default: false }), undefined)).json();
    expect(address.is_default).toBe(true);
  });

  it('refuses to add an address with only orders:read', async () => {
    signedIn(ids.bob, ['orders:read']);
    const { POST } = await import('@/app/api/agent/v1/addresses/route');
    expect((await POST(post(HOME), undefined)).status).toBe(403);
  });

  it('names the missing field in a 400', async () => {
    signedIn(ids.bob, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/addresses/route');
    const res = await POST(post({ ...HOME, city: '' }), undefined);
    expect(res.status).toBe(400);
    expect((await res.json()).error_description).toMatch(/City/);
  });

  it('names the field when one is too long, which Zod alone does not', async () => {
    // "String must contain at most 40 character(s)" is the same sentence for ten fields.
    signedIn(ids.bob, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/addresses/route');
    const res = await POST(post({ ...HOME, postal_code: '9'.repeat(21) }), undefined);
    expect(res.status).toBe(400);
    expect((await res.json()).error_description).toMatch(/postal_code/);
  });

  it('changes only the fields sent, and can make an address the default', async () => {
    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/addresses/route');
    const { PATCH } = await import('@/app/api/agent/v1/addresses/[id]/route');
    const { address } = await (await POST(post(HOME), undefined)).json();

    const res = await PATCH(
      request(`/api/agent/v1/addresses/${address.id}`, {
        method: 'PATCH', token: 'good-token', body: JSON.stringify({ line2: 'Apt 4', is_default: true }),
      }),
      { params: Promise.resolve({ id: String(address.id) }) },
    );
    expect(res.status).toBe(200);
    expect((await res.json()).address).toMatchObject({ line1: '1 Pine St', line2: 'Apt 4', is_default: true });
  });

  it("answers 404 for another customer's address", async () => {
    const [alicesAddress] = await tdb.db.select().from(schema.addresses)
      .where(eq(schema.addresses.customerId, ids.alice));
    signedIn(ids.bob, ['orders:write']);
    const { PATCH } = await import('@/app/api/agent/v1/addresses/[id]/route');
    const res = await PATCH(
      request(`/api/agent/v1/addresses/${alicesAddress.id}`, {
        method: 'PATCH', token: 'good-token', body: JSON.stringify({ label: 'Mine now' }),
      }),
      { params: Promise.resolve({ id: String(alicesAddress.id) }) },
    );
    expect(res.status).toBe(404);
  });

  /** Places an order for Alice that ships to her seeded default address, and returns that address. */
  async function addressAnOrderUsed() {
    const { addToCart } = await import('@/lib/services/cart');
    const { placeOrder } = await import('@/lib/services/orders');
    const [address] = await tdb.db.select().from(schema.addresses)
      .where(eq(schema.addresses.customerId, ids.alice));
    const [card] = await tdb.db.select().from(schema.paymentMethods)
      .where(eq(schema.paymentMethods.customerId, ids.alice));
    await addToCart({ customerId: ids.alice }, ids.productIds[2], 1);
    await placeOrder(ids.alice, { addressId: address.id, paymentMethodId: card.id });
    return address;
  }
  const patchAddress = async (id: number, body: unknown) => {
    const { PATCH } = await import('@/app/api/agent/v1/addresses/[id]/route');
    return PATCH(
      request(`/api/agent/v1/addresses/${id}`, { method: 'PATCH', token: 'good-token', body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: String(id) }) },
    );
  };

  it('refuses to change an address an order used, so past orders keep where they went', async () => {
    const used = await addressAnOrderUsed();
    signedIn(ids.alice, ['orders:write']);
    const res = await patchAddress(used.id, { line1: '9 Elsewhere Rd' });
    expect(res.status).toBe(400);
    expect((await res.json()).error_description).toMatch(/used by past orders/);
    const [after] = await tdb.db.select().from(schema.addresses).where(eq(schema.addresses.id, used.id));
    expect(after.line1).toBe(used.line1);
  });

  it('still lets an address an order used become the default', async () => {
    const used = await addressAnOrderUsed();
    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/addresses/route');
    await POST(post({ ...HOME, is_default: true }), undefined);
    const res = await patchAddress(used.id, { is_default: true });
    expect(res.status).toBe(200);
    expect((await res.json()).address.is_default).toBe(true);
  });

  it('makes only one of two first addresses sent at once the default', async () => {
    await newCustomer();
    signedIn(DAN, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/addresses/route');
    await Promise.all([POST(post(HOME), undefined), POST(post({ ...HOME, label: 'Work' }), undefined)]);
    const rows = await tdb.db.select().from(schema.addresses).where(eq(schema.addresses.customerId, DAN));
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
  });

  it('gives the link to add a card in checkout options', async () => {
    signedIn(ids.alice, ['orders:read']);
    const { GET } = await import('@/app/api/agent/v1/checkout-options/route');
    const body = await (await GET(request('/api/agent/v1/checkout-options', { token: 'good-token' }), undefined)).json();
    expect(body.add_payment_method_url).toBe(`${ORIGIN}/account/payment-methods`);
  });

  it('puts the link to add a card on the refusal when there is none', async () => {
    const { addToCart } = await import('@/lib/services/cart');
    await newCustomer();
    await addToCart({ customerId: DAN }, ids.productIds[2], 1);
    signedIn(DAN, ['orders:write']);
    const { POST: addAddress } = await import('@/app/api/agent/v1/addresses/route');
    await addAddress(post(HOME), undefined);

    const { POST } = await import('@/app/api/agent/v1/orders/route');
    const res = await POST(request('/api/agent/v1/orders', { method: 'POST', token: 'good-token', body: '{}' }), undefined);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.add_payment_method_url).toBe(`${ORIGIN}/account/payment-methods`);
    expect(body.error_description).toContain(`${ORIGIN}/account/payment-methods`);
  });
});

describe('placing an order', () => {
  it('buys the cart, defaults to the saved address and card, and records the agent', async () => {
    const { addToCart } = await import('@/lib/services/cart');
    await addToCart({ customerId: ids.alice }, ids.productIds[2], 2);

    signedIn(ids.alice, ['orders:write'], 'muse-assistant');
    const { POST } = await import('@/app/api/agent/v1/orders/route');
    const res = await POST(
      request('/api/agent/v1/orders', { method: 'POST', token: 'good-token', body: '{}' }),
      undefined,
    );

    expect(res.status).toBe(201);
    const { order } = await res.json();
    expect(order.items[0].quantity).toBe(2);
    // The customer sees this in their own order history, and /account/assistants counts it.
    expect(order.placed_by_agent).toBe('muse-assistant');
    expect(order.payment_method.last4).toBe('4242');
    expect(order.payment_method).not.toHaveProperty('holder_name');
  });

  // The guardrail. placeOrder refuses to charge a total the agent did not confirm, so a
  // price that moved comes back as a refusal rather than as a surprise on the card.
  it('refuses a total the agent did not confirm', async () => {
    const { addToCart } = await import('@/lib/services/cart');
    await addToCart({ customerId: ids.alice }, ids.productIds[2], 1);

    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/orders/route');
    const res = await POST(
      request('/api/agent/v1/orders', {
        method: 'POST',
        token: 'good-token',
        body: JSON.stringify({ expected_total_cents: 1 }),
      }),
      undefined,
    );

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('price_changed');
  });

  it('refuses an empty cart with 400 rather than placing nothing', async () => {
    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/orders/route');

    const res = await POST(
      request('/api/agent/v1/orders', { method: 'POST', token: 'good-token', body: '{}' }),
      undefined,
    );

    expect(res.status).toBe(400);
  });

  // An agent may spend the customer's money; it may not decide where the parcel goes or
  // which card pays. Both ids are looked up scoped by customer inside placeOrder.
  it("refuses another customer's address", async () => {
    const { addToCart } = await import('@/lib/services/cart');
    await addToCart({ customerId: ids.alice }, ids.productIds[2], 1);
    const carols = await defaultsFor(ids.carol);

    signedIn(ids.alice, ['orders:write']);
    const { POST } = await import('@/app/api/agent/v1/orders/route');
    const res = await POST(
      request('/api/agent/v1/orders', {
        method: 'POST',
        token: 'good-token',
        body: JSON.stringify({ address_id: carols.addressId }),
      }),
      undefined,
    );

    expect(res.status).toBe(403);
  });
});

describe('the catalog', () => {
  // Browsing is public to people, so it is public to their assistants. A scope here would
  // mean asking the customer for access before answering a question the website answers
  // to anyone.
  it('needs no token', async () => {
    const { GET } = await import('@/app/api/agent/v1/products/route');

    const res = await GET(request('/api/agent/v1/products?q=mug'));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.products.map((p: { slug: string }) => p.slug)).toEqual(['trail-mug']);
  });

  // THE LINK, SAID RATHER THAN GUESSED. An assistant that names a product wants to link
  // it, and the only hint it had was this API's own path — /products, plural, while the
  // page is singular. Assistants guessed the plural and sent customers to a 404.
  it('gives each product the URL of its page', async () => {
    const { GET } = await import('@/app/api/agent/v1/products/route');

    const res = await GET(request('/api/agent/v1/products?q=mug'));

    const body = await res.json();
    expect(body.products[0].url).toBe(`${ORIGIN}/product/trail-mug`);
    expect(body.products[0].url).not.toContain('/products/');
  });

  // The photo path really is the plural one, with an extension — it is a file in public/,
  // not the page. Said outright so nobody has to work out that the two differ.
  it('gives each product the URL of its photo', async () => {
    const { GET } = await import('@/app/api/agent/v1/products/route');

    const res = await GET(request('/api/agent/v1/products?q=mug'));

    const body = await res.json();
    expect(body.products[0].image_url).toBe(`${ORIGIN}/products/trail-mug.webp`);
  });

  // The two halves of that promise live in different files, so this is what stops them
  // drifting: the URL above is only true while a page answers at that path.
  it('names a path the website actually serves', () => {
    expect(existsSync('app/product/[slug]/page.tsx')).toBe(true);
  });
});

describe('the documents an agent discovers this API through', () => {
  it('names the API as its own resource, on the host it was asked on', async () => {
    const { GET } = await import('@/app/api/agent/v1/openapi.json/route');

    const doc = await (await GET(request('/api/agent/v1/openapi.json'))).json();

    // servers[0].url IS the resource identifier: what tokens are minted for, and what the
    // protected resource metadata has to repeat character for character.
    expect(doc.servers[0].url).toBe(`${ORIGIN}/api/agent/v1`);
    expect(doc.openapi).toBe('3.1.0');
  });

  it('describes every endpoint the routes expose', async () => {
    const { GET } = await import('@/app/api/agent/v1/openapi.json/route');
    const doc = await (await GET(request('/api/agent/v1/openapi.json'))).json();

    expect(Object.keys(doc.paths).sort()).toEqual([
      '/addresses', '/addresses/{id}', '/cart', '/cart/items', '/checkout-options', '/orders',
      '/orders/{orderNumber}', '/products',
    ]);
  });

  it('publishes metadata whose resource is exactly that URL', async () => {
    process.env.DESCOPE_ISSUER = 'https://auth.northbound.camp/v1/apps/P3KIVAYZ';
    const { GET } = await import(
      '@/app/.well-known/oauth-protected-resource/api/agent/v1/route'
    );

    const body = await (await GET(
      request('/.well-known/oauth-protected-resource/api/agent/v1'),
    )).json();

    // A document whose `resource` names anything else is one a client discards: it asked
    // about one resource and was answered about another.
    expect(body.resource).toBe(`${ORIGIN}/api/agent/v1`);
    expect(body.authorization_servers).toEqual([
      'https://auth.northbound.camp/v1/apps/P3KIVAYZ',
    ]);
    expect(body.scopes_supported).toEqual(['orders:read', 'orders:write']);
  });

  // The path is derived, not written down: RFC 9728 puts the well-known segment BETWEEN
  // the origin and the resource's path, and a client builds the same URL for itself.
  it('is published where a client will look for it', async () => {
    const { resourceMetadataUrl } = await import('@/lib/api/resource');

    expect(resourceMetadataUrl(request('/api/agent/v1/orders'))).toBe(
      `${ORIGIN}/.well-known/oauth-protected-resource/api/agent/v1`,
    );
  });

  // The defect this caught in production: Vercel reports x-forwarded-host as
  // www.northbound.camp even for a request to the apex, so the resource identifier and
  // the 401's resource_metadata both named a host that organization.domain does not.
  it('names this site by the domain it publishes, whatever the proxy says', async () => {
    const { apiBaseUrl } = await import('@/lib/api/resource');
    const forwarded = new Request('http://10.0.0.1/api/agent/v1/orders', {
      headers: { 'x-forwarded-host': 'www.northbound.camp', 'x-forwarded-proto': 'https' },
    });

    expect(apiBaseUrl(forwarded)).toBe(`${ORIGIN}/api/agent/v1`);
  });

  // PUBLIC_ORIGIN still wins, because a deployment that knows better has to be able to
  // say so without editing code.
  it('lets PUBLIC_ORIGIN override the lot', async () => {
    process.env.PUBLIC_ORIGIN = 'https://staging.northbound.camp';
    try {
      const { apiBaseUrl } = await import('@/lib/api/resource');

      expect(apiBaseUrl(request('/api/agent/v1/orders')))
        .toBe('https://staging.northbound.camp/api/agent/v1');
    } finally {
      delete process.env.PUBLIC_ORIGIN;
    }
  });
});

async function defaultsFor(customerId: number) {
  const [address] = await tdb.db.select().from(schema.addresses)
    .where(eq(schema.addresses.customerId, customerId));
  const [payment] = await tdb.db.select().from(schema.paymentMethods)
    .where(eq(schema.paymentMethods.customerId, customerId));
  return { addressId: address.id, paymentMethodId: payment.id };
}

async function placeFor(customerId: number): Promise<number> {
  const { addToCart } = await import('@/lib/services/cart');
  const { placeOrder } = await import('@/lib/services/orders');
  await addToCart({ customerId }, ids.productIds[2], 1);
  const order = await placeOrder(customerId, await defaultsFor(customerId));
  return order.orderNumber;
}
