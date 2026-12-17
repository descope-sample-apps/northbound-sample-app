import { randomBytes, randomInt } from 'node:crypto';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { addresses, customers, orderApprovals, paymentMethods, type Customer, type OrderApproval } from '@/db/schema';
import { formatCents } from '@/lib/money';
import { getCart } from '@/lib/services/cart';
import { quoteLines } from '@/lib/services/quote';
import { placeOrder } from '@/lib/services/orders';
import {
  NotFoundError, OutOfStockError, OwnershipError, PriceChangedError, ServiceError, ValidationError,
} from '@/lib/services/errors';
import { cibaConfig, pollCiba, startCiba, type CibaConfig } from './ciba';

/**
 * Customer approval of an assistant's purchase, run by the store itself.
 *
 * An assistant whose token has orders:read but not orders:write asks to place the cart. The
 * store freezes the cart, starts a Descope CIBA request naming what's bought and a code, and
 * answers 202 with a URL to poll. The customer approves or denies it in the Northbound app.
 *
 * POLLED LAZILY, ON THE ASSISTANT'S OWN REQUESTS. Each GET of the approval may ask Descope
 * once, and only when Descope's interval has passed: the row's next_poll_at is claimed with a
 * single conditional UPDATE, so two polls arriving together make one call to Descope, and
 * polling faster than Descope allows just returns the stored state. There is no background
 * worker to run or lose on a restart, and every instance sees the same row. The cost is that
 * an approval nobody polls is never placed — which is right: an assistant that has gone away
 * should not buy something on its own later.
 *
 * WHAT IS PLACED IS WHAT WAS APPROVED. The order goes through placeOrder with the frozen lines
 * and total, checked in the same transaction that charges. A cart changed after the request,
 * or a price that moved, fails the approval instead of buying something else.
 */

/** How many approvals one customer can have waiting at once, so an assistant can't flood their phone. */
export const MAX_PENDING_APPROVALS = 3;

/** The items part of the message stays short enough to read on a lock screen. */
const MAX_ITEMS_TEXT = 100;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export type ApprovalLine = { productId: number; quantity: number; name: string; unitPriceCents: number };

export function approvalsEnabled(): boolean {
  return cibaConfig() !== null;
}

function newCode(): string {
  return Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
}

/**
 * "Buy 2 × Trailhead Wool Socks, Ridgeline 3L Hardshell for $512.00. Code K7P2QX".
 *
 * The Northbound app parses exactly this shape (BindingMessage.swift): `Buy <items> for
 * <$total>`, then `. Code ` and the code. A long basket is cut to the first few lines and
 * "and N more", so the phone still shows the total and the code.
 */
export function bindingMessage(lines: Array<{ name: string; quantity: number }>, totalCents: number, code: string): string {
  const named = lines.map((line) => (line.quantity > 1 ? `${line.quantity} × ${line.name}` : line.name));
  let items = named.join(', ');
  if (items.length > MAX_ITEMS_TEXT) {
    let shown = 1;
    while (shown < named.length - 1 && named.slice(0, shown + 1).join(', ').length <= MAX_ITEMS_TEXT) shown += 1;
    items = `${named.slice(0, shown).join(', ')} and ${named.length - shown} more`;
  }
  return `Buy ${items} for ${formatCents(totalCents)}. Code ${code}`;
}

export class ApprovalUnavailableError extends ServiceError {
  readonly code = 'approval_unavailable';
  constructor() {
    super("The customer's approval could not be requested right now. Try again shortly.");
  }
}

export class TooManyApprovalsError extends ServiceError {
  readonly code = 'too_many_approvals';
  constructor() {
    super(`This customer already has ${MAX_PENDING_APPROVALS} purchases waiting for approval. Wait for them to answer or for one to expire.`);
  }
}

/**
 * Freezes the cart and asks the customer to approve it. Throws a ServiceError for anything
 * that would make the order fail anyway — an empty cart, an unavailable product, a total
 * that isn't the one the assistant expected — so the customer is never asked to approve an
 * order that can't be placed.
 */
export async function requestApproval(input: {
  customer: Customer;
  agent: string;
  addressId: number;
  paymentMethodId: number;
  expectedTotalCents?: number;
  /**
   * Buy these lines rather than the cart (a UCP checkout). The cart is then neither read
   * nor touched, now or when the order is placed.
   */
  lines?: Array<{ productId: number; quantity: number }>;
}): Promise<OrderApproval> {
  const config = cibaConfig();
  if (!config) throw new ApprovalUnavailableError();
  const { customer } = input;

  const [address] = await db.select({ id: addresses.id }).from(addresses)
    .where(and(eq(addresses.id, input.addressId), eq(addresses.customerId, customer.id))).limit(1);
  if (!address) throw new OwnershipError('Address');
  const [payment] = await db.select({ id: paymentMethods.id }).from(paymentMethods)
    .where(and(eq(paymentMethods.id, input.paymentMethodId), eq(paymentMethods.customerId, customer.id))).limit(1);
  if (!payment) throw new OwnershipError('Payment method');

  const cart = input.lines ? await quoteLines(input.lines) : await getCart({ customerId: customer.id });
  if (input.lines && cart.items.length !== input.lines.length) {
    throw new ValidationError('A product in this order no longer exists');
  }
  if (cart.items.length === 0) throw new ValidationError('Your cart is empty');
  for (const line of cart.items) {
    if (!line.isActive) throw new ValidationError(`${line.name} is no longer available`);
    if (line.quantity > line.stockQty) throw new OutOfStockError(line.name, line.stockQty);
  }
  if (input.expectedTotalCents !== undefined && input.expectedTotalCents !== cart.totalCents) {
    throw new PriceChangedError(input.expectedTotalCents, cart.totalCents);
  }

  const now = new Date();
  const [{ waiting }] = await db.select({ waiting: sql<number>`count(*)` }).from(orderApprovals)
    .where(and(
      eq(orderApprovals.customerId, customer.id),
      eq(orderApprovals.status, 'pending'),
      gt(orderApprovals.expiresAt, now),
    ));
  if (Number(waiting) >= MAX_PENDING_APPROVALS) throw new TooManyApprovalsError();

  const lines: ApprovalLine[] = cart.items.map((line) => ({
    productId: line.productId,
    quantity: line.quantity,
    name: line.name,
    unitPriceCents: line.unitPriceCents,
  }));
  const code = newCode();
  const message = bindingMessage(lines, cart.totalCents, code);

  let started;
  try {
    started = await startCiba(config, { email: customer.email, bindingMessage: message });
  } catch (error) {
    // Descope's error code and description only: nothing here carries the secret.
    console.warn(JSON.stringify({
      event: 'order_approval_request_failed',
      customer: customer.id,
      error: error instanceof Error ? error.message : String(error),
    }));
    throw new ApprovalUnavailableError();
  }

  const [approval] = await db.insert(orderApprovals).values({
    id: `apr_${randomBytes(16).toString('base64url')}`,
    customerId: customer.id,
    agentId: input.agent,
    status: 'pending',
    source: input.lines ? 'lines' : 'cart',
    authReqId: started.authReqId,
    code,
    bindingMessage: message,
    items: JSON.stringify(lines),
    totalCents: cart.totalCents,
    addressId: input.addressId,
    paymentMethodId: input.paymentMethodId,
    intervalSeconds: started.interval,
    nextPollAt: new Date(now.getTime() + started.interval * 1000),
    expiresAt: new Date(now.getTime() + started.expiresIn * 1000),
    createdAt: now,
  }).returning();

  console.log(JSON.stringify({ event: 'order_approval_requested', approval: approval.id, customer: customer.id, agent: input.agent }));
  return approval;
}

/**
 * The approval as it stands, asking Descope first if it is still waiting and its interval
 * has passed. Only the assistant that asked, for the customer it asked for, can see it:
 * anyone else gets not found.
 */
export async function checkApproval(id: string, owner: { customerId: number; agent: string }): Promise<OrderApproval> {
  const approval = await load(id, owner);
  if (approval.status !== 'pending') return approval;

  const now = new Date();
  if (approval.expiresAt <= now) {
    await finish(approval.id, 'pending', { status: 'expired', decidedAt: now });
    return load(id, owner);
  }

  const config = cibaConfig();
  if (!config) return approval;

  // The lease: whoever moves next_poll_at forward is the one request that asks Descope.
  const [leased] = await db.update(orderApprovals)
    .set({ nextPollAt: new Date(now.getTime() + approval.intervalSeconds * 1000) })
    .where(and(
      eq(orderApprovals.id, approval.id),
      eq(orderApprovals.status, 'pending'),
      lte(orderApprovals.nextPollAt, now),
    ))
    .returning();
  if (!leased) return approval;

  await askDescope(config, leased);
  return load(id, owner);
}

async function load(id: string, owner: { customerId: number; agent: string }): Promise<OrderApproval> {
  const [approval] = await db.select().from(orderApprovals)
    .where(and(
      eq(orderApprovals.id, id),
      eq(orderApprovals.customerId, owner.customerId),
      eq(orderApprovals.agentId, owner.agent),
    ))
    .limit(1);
  if (!approval) throw new NotFoundError('Approval');
  return approval;
}

/** Moves an approval out of `from`, only if it is still there. False when another request got there first. */
async function finish(id: string, from: OrderApproval['status'], values: Partial<OrderApproval>): Promise<boolean> {
  const updated = await db.update(orderApprovals).set(values)
    .where(and(eq(orderApprovals.id, id), eq(orderApprovals.status, from)))
    .returning({ id: orderApprovals.id });
  return updated.length > 0;
}

async function askDescope(config: CibaConfig, approval: OrderApproval): Promise<void> {
  let result;
  try {
    result = await pollCiba(config, approval.authReqId);
  } catch (error) {
    // Network trouble is not an answer. Stay pending; the next poll asks again.
    console.warn(JSON.stringify({ event: 'order_approval_poll_failed', approval: approval.id, error: error instanceof Error ? error.message : String(error) }));
    return;
  }

  const now = new Date();
  switch (result.status) {
    case 'pending':
      if (result.slowDown) {
        // CIBA: poll at least 5 seconds slower from now on.
        const interval = approval.intervalSeconds + 5;
        await db.update(orderApprovals)
          .set({ intervalSeconds: interval, nextPollAt: new Date(now.getTime() + interval * 1000) })
          .where(and(eq(orderApprovals.id, approval.id), eq(orderApprovals.status, 'pending')));
      }
      return;
    case 'denied':
    case 'expired':
      await finish(approval.id, 'pending', { status: result.status, decidedAt: now });
      return;
    case 'error':
      console.warn(JSON.stringify({ event: 'order_approval_poll_failed', approval: approval.id, error: result.error }));
      if (result.error.startsWith('approval token did not verify')) {
        await finish(approval.id, 'pending', {
          status: 'failed', decidedAt: now, failure: 'approval_invalid',
          failureDescription: 'The approval Descope returned could not be verified, so nothing was bought.',
        });
      }
      return;
    case 'approved':
      await place(approval, result.claims);
  }
}

async function place(approval: OrderApproval, claims: Record<string, unknown>): Promise<void> {
  const now = new Date();
  const [customer] = await db.select().from(customers).where(eq(customers.id, approval.customerId)).limit(1);
  const sub = typeof claims.sub === 'string' ? claims.sub : undefined;

  if (!customer || !sub || !(await approvedByCustomer(claims, sub, customer))) {
    console.warn(JSON.stringify({ event: 'order_approval_wrong_approver', approval: approval.id, customer: approval.customerId }));
    await finish(approval.id, 'pending', {
      status: 'failed', decidedAt: now, failure: 'approver_mismatch',
      failureDescription: 'The approval did not come from this customer, so nothing was bought.',
    });
    return;
  }

  // Claimed before placing, so the order can only ever be placed once for this approval.
  if (!(await finish(approval.id, 'pending', { status: 'placing', approvedBy: sub }))) return;

  const lines = JSON.parse(approval.items) as ApprovalLine[];
  try {
    const order = await placeOrder(approval.customerId, {
      addressId: approval.addressId,
      paymentMethodId: approval.paymentMethodId,
      expectedTotalCents: approval.totalCents,
      ...(approval.source === 'lines'
        ? { lines: lines.map(({ productId, quantity }) => ({ productId, quantity })) }
        : { expectedLines: lines.map(({ productId, quantity }) => ({ productId, quantity })) }),
      placedByAgent: approval.agentId,
    });
    await finish(approval.id, 'placing', { status: 'approved', decidedAt: new Date(), orderNumber: order.orderNumber });
    console.log(JSON.stringify({ event: 'order_approval_placed', approval: approval.id, order: order.orderNumber }));
  } catch (error) {
    const failure = error instanceof ServiceError ? error.code : 'order_failed';
    const description = error instanceof ServiceError
      ? `The customer approved, but the order could not be placed: ${error.message}.`
      : 'The customer approved, but the order could not be placed.';
    if (!(error instanceof ServiceError)) console.error('order approval placement failed', error);
    await finish(approval.id, 'placing', { status: 'failed', decidedAt: new Date(), failure, failureDescription: description });
  }
}

/**
 * Whether the approving token names this customer.
 *
 * Its email claim when it has one: Descope's user and Northbound's customer are the same
 * person when their emails match, the rule lib/agentSession/descope.ts signs agents in by.
 * A token without one is checked by asking Descope which user has the customer's email, and
 * comparing that user's ID with `sub` — which needs DESCOPE_PROJECT_ID and
 * DESCOPE_MANAGEMENT_KEY. Neither available, it fails closed.
 */
async function approvedByCustomer(claims: Record<string, unknown>, sub: string, customer: Customer): Promise<boolean> {
  if (typeof claims.email === 'string') return claims.email.toLowerCase() === customer.email.toLowerCase();

  const projectId = process.env.DESCOPE_PROJECT_ID;
  const managementKey = process.env.DESCOPE_MANAGEMENT_KEY;
  if (!projectId || !managementKey) return false;
  const base = process.env.DESCOPE_BASE_URL || 'https://api.descope.com';
  try {
    // A search with the email in the body, so it stays out of URLs and access logs.
    const response = await fetch(`${base}/v2/mgmt/user/search`, {
      method: 'POST',
      headers: { authorization: `Bearer ${projectId}:${managementKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ emails: [customer.email], limit: 2 }),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { users?: Array<{ userId?: unknown }> };
    return (body.users ?? []).some((user) => user.userId === sub);
  } catch {
    return false;
  }
}
