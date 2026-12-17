import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import * as schema from '@/db/schema';
import { withTestDb, seedMinimal, type TestDb } from './harness';

/**
 * Customer approval of an assistant's purchase, run by the store: an assistant with only
 * orders:read places an order, gets 202 and a code, and polls until the customer answers on
 * their phone.
 *
 * Descope is faked at fetch, not at the module, so the store's own CIBA client — the
 * bc-authorize request, the token polls, slow_down, and verifying the approval token's
 * signature — runs as it would against Descope.
 */

const ORIGIN = 'https://northbound.camp';
const DISCOVERY = 'https://auth.northbound.camp/v1/apps/P1/.well-known/openid-configuration';
const ISSUER = 'https://auth.northbound.camp/v1/apps/P1';
const SECRET = 'shh-ciba-client-secret';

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
  inspectAgentToken: async (token: string) => {
    const session = await resolveAgentToken(token);
    return session ? { session } : { session: null, reason: 'not a token this test accepts' };
  },
  descopeIssuer: async () => ISSUER,
}));

// ---- a fake Descope -------------------------------------------------------------------------

type TokenAnswer = 'pending' | 'slow_down' | 'denied' | 'expired' | { approve: Record<string, unknown>; forged?: boolean };

let signingKey: CryptoKey;
let forgedKey: CryptoKey;
let publicJwk: JWK;

const descope = {
  answer: 'pending' as TokenAnswer,
  interval: 5,
  expiresIn: 120,
  authorizeCalls: [] as URLSearchParams[],
  tokenCalls: [] as URLSearchParams[],
  issuedTokens: [] as string[],
};

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey as CryptoKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
  forgedKey = (await generateKeyPair('RS256')).privateKey as CryptoKey;
});

async function approvalToken(claims: Record<string, unknown>, forged = false): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(forged ? forgedKey : signingKey);
}

async function fakeDescope(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : init?.body?.toString() ?? '');

  if (url === DISCOVERY) {
    return Response.json({
      issuer: ISSUER,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      backchannel_authentication_endpoint: `${ISSUER}/bc-authorize`,
    });
  }
  if (url === `${ISSUER}/jwks`) return Response.json({ keys: [publicJwk] });
  if (url === `${ISSUER}/bc-authorize`) {
    descope.authorizeCalls.push(form);
    return Response.json({ auth_req_id: `req-${descope.authorizeCalls.length}`, expires_in: descope.expiresIn, interval: descope.interval });
  }
  if (url === `${ISSUER}/token`) {
    descope.tokenCalls.push(form);
    const answer = descope.answer;
    if (typeof answer === 'object') {
      const token = await approvalToken(answer.approve, answer.forged);
      descope.issuedTokens.push(token);
      return Response.json({ access_token: token, token_type: 'Bearer', expires_in: 600 });
    }
    const error = answer === 'pending' ? 'authorization_pending'
      : answer === 'denied' ? 'access_denied'
      : answer === 'expired' ? 'expired_token'
      : 'slow_down';
    return Response.json({ error }, { status: 400 });
  }
  throw new Error(`unexpected fetch to ${url}`);
}

// ---- setup ----------------------------------------------------------------------------------

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-16T12:00:00Z'));

  tdb = await withTestDb();
  ids = await seedMinimal(tdb);
  (globalThis as { __testDb?: unknown }).__testDb = tdb.db;
  resolveAgentToken.mockReset();

  Object.assign(descope, { answer: 'pending', interval: 5, expiresIn: 120, authorizeCalls: [], tokenCalls: [], issuedTokens: [] });
  vi.stubGlobal('fetch', vi.fn(fakeDescope));
  process.env.DESCOPE_DISCOVERY_URL = DISCOVERY;
  process.env.CIBA_CLIENT_ID = 'store-ciba-client';
  process.env.CIBA_CLIENT_SECRET = SECRET;

  const { resetCibaCache } = await import('@/lib/agentSession/ciba');
  resetCibaCache();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await tdb.close();
  for (const name of ['DESCOPE_DISCOVERY_URL', 'CIBA_CLIENT_ID', 'CIBA_CLIENT_SECRET', 'DESCOPE_PROJECT_ID', 'DESCOPE_MANAGEMENT_KEY']) {
    delete process.env[name];
  }
});

/** Tokens: `good-token` is the customer's assistant, `other-agent` another assistant for them. */
function signedIn(customerId: number, scopes: string[]) {
  resolveAgentToken.mockImplementation(async (token: string) => {
    const agent = token === 'good-token' ? 'agent-under-test' : token === 'other-agent' ? 'some-other-agent' : null;
    if (!agent) return null;
    const [customer] = await tdb.db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
    return { customer, agent, email: customer.email, scopes };
  });
}

function request(path: string, init: RequestInit & { token?: string } = {}) {
  const { token = 'good-token', ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('authorization', `Bearer ${token}`);
  if (rest.body) headers.set('content-type', 'application/json');
  return new Request(`${ORIGIN}${path}`, { ...rest, headers });
}

async function fillCart(customerId: number) {
  const { addToCart } = await import('@/lib/services/cart');
  await addToCart({ customerId }, ids.productIds[2], 2); // 2 × Trail Enamel Mug
  await addToCart({ customerId }, ids.productIds[0], 1); // Cascade 45L Expedition Pack
}

async function placeOrder(body: Record<string, unknown> = {}, token = 'good-token') {
  const { POST } = await import('@/app/api/agent/v1/orders/route');
  return POST(request('/api/agent/v1/orders', { method: 'POST', body: JSON.stringify(body), token }), undefined);
}

async function poll(approvalId: string, token = 'good-token') {
  const { GET } = await import('@/app/api/agent/v1/approvals/[approvalId]/route');
  const res = await GET(request(`/api/agent/v1/approvals/${approvalId}`, { token }), { params: Promise.resolve({ approvalId }) });
  return { res, body: await res.json() };
}

function later(seconds: number) {
  vi.setSystemTime(new Date(Date.now() + seconds * 1000));
}

async function ordersFor(customerId: number) {
  return tdb.db.select().from(schema.orders).where(eq(schema.orders.customerId, customerId));
}

async function cartLines(customerId: number) {
  const { getCart } = await import('@/lib/services/cart');
  return (await getCart({ customerId })).items.map(({ productId, quantity }) => ({ productId, quantity }));
}

/** An assistant with orders:read asks for Alice's cart; returns the 202's body. */
async function requested() {
  signedIn(ids.alice, ['orders:read']);
  await fillCart(ids.alice);
  const res = await placeOrder();
  expect(res.status).toBe(202);
  return res.json();
}

// ---- tests ----------------------------------------------------------------------------------

describe('without CIBA settings', () => {
  it('still refuses orders:read with 403 insufficient_scope', async () => {
    delete process.env.CIBA_CLIENT_ID;
    delete process.env.CIBA_CLIENT_SECRET;
    signedIn(ids.alice, ['orders:read']);
    await fillCart(ids.alice);

    const res = await placeOrder();

    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
    expect(descope.authorizeCalls).toHaveLength(0);
  });
});

describe('asking for approval', () => {
  it('answers 202 with a code, freezes the cart and pushes what is bought to the customer', async () => {
    signedIn(ids.alice, ['orders:read']);
    await fillCart(ids.alice);

    const res = await placeOrder({ expected_total_cents: 49476 });
    const body = await res.json();

    expect(res.status).toBe(202);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(res.headers.get('location')).toBe(body.poll_url);
    expect(body.status).toBe('pending_approval');
    expect(body.code).toMatch(/^[A-Z2-9]{6}$/);
    expect(body.poll_url).toBe(`${ORIGIN}/api/agent/v1/approvals/${body.approval_id}`);
    expect(body.total_cents).toBe(49476);
    expect(body.items).toEqual([
      { product_id: ids.productIds[2], name: 'Trail Enamel Mug', quantity: 2 },
      { product_id: ids.productIds[0], name: 'Cascade 45L Expedition Pack', quantity: 1 },
    ]);
    // The exact shape the Northbound app parses (BindingMessage.swift).
    expect(body.message).toBe(`Buy 2 × Trail Enamel Mug, Cascade 45L Expedition Pack for $494.76. Code ${body.code}`);

    const [sent] = descope.authorizeCalls;
    expect(sent.get('login_hint')).toBe('alice@example.com');
    expect(sent.get('binding_message')).toBe(body.message);
    expect(sent.get('client_id')).toBe('store-ciba-client');
    expect(sent.get('scope')).toBe('openid');

    expect(await ordersFor(ids.alice)).toHaveLength(0);
    expect(JSON.stringify(body)).not.toContain('req-1');
  });

  it('does not ask the customer to approve an order that would fail', async () => {
    signedIn(ids.alice, ['orders:read']);
    await fillCart(ids.alice);

    const wrongTotal = await placeOrder({ expected_total_cents: 100 });
    expect(wrongTotal.status).toBe(409);

    const { clearCart } = await import('@/lib/services/cart');
    await clearCart({ customerId: ids.alice });
    const empty = await placeOrder();
    expect(empty.status).toBe(400);

    expect(descope.authorizeCalls).toHaveLength(0);
  });

  it('caps how many approvals can wait on one customer', async () => {
    signedIn(ids.alice, ['orders:read']);
    await fillCart(ids.alice);
    for (let i = 0; i < 3; i += 1) expect((await placeOrder()).status).toBe(202);

    const res = await placeOrder();

    expect(res.status).toBe(429);
    expect(descope.authorizeCalls).toHaveLength(3);
  });

  it('still places straight away for orders:write', async () => {
    signedIn(ids.alice, ['orders:write']);
    await fillCart(ids.alice);

    const res = await placeOrder();

    expect(res.status).toBe(201);
    expect(descope.authorizeCalls).toHaveLength(0);
  });
});

describe('polling', () => {
  it('stays pending, and does not ask Descope faster than its interval', async () => {
    const { approval_id } = await requested();

    const early = await poll(approval_id);
    expect(early.body.status).toBe('pending_approval');
    expect(descope.tokenCalls).toHaveLength(0);

    later(5);
    const due = await poll(approval_id);
    expect(due.body.status).toBe('pending_approval');
    expect(due.res.headers.get('retry-after')).toBe('5');
    expect(descope.tokenCalls).toHaveLength(1);
    expect(descope.tokenCalls[0].get('grant_type')).toBe('urn:openid:params:grant-type:ciba');
    expect(descope.tokenCalls[0].get('auth_req_id')).toBe('req-1');

    const again = await poll(approval_id);
    expect(again.body.status).toBe('pending_approval');
    expect(descope.tokenCalls).toHaveLength(1);
  });

  it('slows down when Descope says slow_down', async () => {
    const { approval_id } = await requested();
    descope.answer = 'slow_down';

    later(5);
    const { res } = await poll(approval_id);

    expect(res.headers.get('retry-after')).toBe('10');
    later(5);
    await poll(approval_id);
    expect(descope.tokenCalls).toHaveLength(1);
  });

  it('places the approved order and returns it', async () => {
    const { approval_id } = await requested();
    descope.answer = { approve: { sub: 'U-alice', email: 'Alice@Example.com' } };

    later(5);
    const { res, body } = await poll(approval_id);

    expect(res.status).toBe(200);
    expect(res.headers.get('retry-after')).toBeNull();
    expect(body.status).toBe('approved');
    expect(body.order.total_cents).toBe(49476);
    expect(body.order.items.map((i: { name: string; quantity: number }) => [i.name, i.quantity])).toEqual([
      ['Trail Enamel Mug', 2],
      ['Cascade 45L Expedition Pack', 1],
    ]);

    const orders = await ordersFor(ids.alice);
    expect(orders).toHaveLength(1);
    expect(orders[0].orderNumber).toBe(body.order.order_number);
    expect(orders[0].placedByAgent).toBe('agent-under-test');
    expect(await cartLines(ids.alice)).toEqual([]);

    const [row] = await tdb.db.select().from(schema.orderApprovals);
    expect(row.approvedBy).toBe('U-alice');

    // Asked again, it is the same order: Descope is not asked and nothing is placed twice.
    later(60);
    const again = await poll(approval_id);
    expect(again.body.order.order_number).toBe(body.order.order_number);
    expect(descope.tokenCalls).toHaveLength(1);
    expect(await ordersFor(ids.alice)).toHaveLength(1);
  });

  it('buys nothing when the customer denies it', async () => {
    const { approval_id } = await requested();
    descope.answer = 'denied';

    later(5);
    const { body } = await poll(approval_id);

    expect(body.status).toBe('denied');
    expect(body.order).toBeUndefined();
    expect(await ordersFor(ids.alice)).toHaveLength(0);
    expect(await cartLines(ids.alice)).toHaveLength(2);
  });

  it('expires when Descope says the request expired', async () => {
    const { approval_id } = await requested();
    descope.answer = 'expired';

    later(5);
    const { body } = await poll(approval_id);

    expect(body.status).toBe('expired');
    expect(await ordersFor(ids.alice)).toHaveLength(0);
  });

  it('expires on its own clock without asking Descope', async () => {
    const { approval_id, expires_at } = await requested();
    descope.answer = { approve: { sub: 'U-alice', email: 'alice@example.com' } };

    vi.setSystemTime(new Date(expires_at));
    const { body } = await poll(approval_id);

    expect(body.status).toBe('expired');
    expect(descope.tokenCalls).toHaveLength(0);
    expect(await ordersFor(ids.alice)).toHaveLength(0);
  });

  it('buys nothing when the cart changed after the customer was asked', async () => {
    const { approval_id } = await requested();
    // The assistant slips something else in after asking.
    const { addToCart } = await import('@/lib/services/cart');
    await addToCart({ customerId: ids.alice }, ids.productIds[1], 1);
    descope.answer = { approve: { sub: 'U-alice', email: 'alice@example.com' } };

    later(5);
    const { body } = await poll(approval_id);

    expect(body.status).toBe('failed');
    expect(body.error).toBe('cart_changed');
    expect(await ordersFor(ids.alice)).toHaveLength(0);
    // The cart is left as it is: nothing was bought, so nothing was taken out of it.
    expect(await cartLines(ids.alice)).toHaveLength(3);
  });

  it('buys nothing when the approval came from someone else', async () => {
    const { approval_id } = await requested();
    descope.answer = { approve: { sub: 'U-bob', email: 'bob@example.com' } };

    later(5);
    const { body } = await poll(approval_id);

    expect(body.status).toBe('failed');
    expect(body.error).toBe('approver_mismatch');
    expect(await ordersFor(ids.alice)).toHaveLength(0);
  });

  it('buys nothing when the approval token is not signed by Descope', async () => {
    const { approval_id } = await requested();
    descope.answer = { approve: { sub: 'U-alice', email: 'alice@example.com' }, forged: true };

    later(5);
    const { body } = await poll(approval_id);

    expect(body.status).toBe('failed');
    expect(body.error).toBe('approval_invalid');
    expect(await ordersFor(ids.alice)).toHaveLength(0);
  });

  it('matches a token without an email by asking Descope who the customer is', async () => {
    process.env.DESCOPE_PROJECT_ID = 'P1';
    process.env.DESCOPE_MANAGEMENT_KEY = 'mgmt-key';
    const { approval_id } = await requested();
    descope.answer = { approve: { sub: 'U-alice' } };
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith('/v2/mgmt/user/search')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ emails: ['alice@example.com'] });
        return Response.json({ users: [{ userId: 'U-alice' }] });
      }
      return base(input, init);
    });

    later(5);
    const { body } = await poll(approval_id);

    expect(body.status).toBe('approved');
  });

  it('is not found for another assistant or another customer', async () => {
    const { approval_id } = await requested();

    expect((await poll(approval_id, 'other-agent')).res.status).toBe(404);

    signedIn(ids.bob, ['orders:read']);
    expect((await poll(approval_id)).res.status).toBe(404);
  });

  it('never logs the client secret or the approval token', async () => {
    const logged: string[] = [];
    for (const method of ['log', 'warn', 'error', 'info'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    }
    const { approval_id } = await requested();
    descope.answer = { approve: { sub: 'U-alice', email: 'alice@example.com' } };
    later(5);
    await poll(approval_id);

    const all = logged.join('\n');
    expect(all).not.toContain(SECRET);
    for (const token of descope.issuedTokens) expect(all).not.toContain(token);
  });
});

describe('the binding message', () => {
  it('cuts a long basket to the first lines and a count, keeping the total and code', async () => {
    const { bindingMessage } = await import('@/lib/agentSession/orderApprovals');
    const lines = Array.from({ length: 8 }, (_, i) => ({ name: `Very Long Product Name Number ${i + 1}`, quantity: i === 0 ? 2 : 1 }));

    const message = bindingMessage(lines, 123456, 'K7P2QX');

    expect(message).toMatch(/^Buy 2 × Very Long Product Name Number 1, .+ and \d+ more for \$1234\.56\. Code K7P2QX$/);
    expect(message.length).toBeLessThan(160);
  });
});
