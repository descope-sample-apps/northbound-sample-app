import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { products, ucpCheckouts, type Address, type PaymentMethod, type UcpCheckout } from '@/db/schema';
import type { AgentSession } from '@/lib/agentSession/descope';
import { approvalsEnabled, checkApproval, requestApproval } from '@/lib/agentSession/orderApprovals';
import { addPaymentMethodUrl, addressShape } from '@/lib/api/shapes';
import { listAddresses } from '@/lib/services/addresses';
import { NotFoundError, ServiceError } from '@/lib/services/errors';
import { getOrder, placeOrder } from '@/lib/services/orders';
import { listPaymentMethods } from '@/lib/services/paymentMethods';
import { quoteLines } from '@/lib/services/quote';
import { APPROVAL_EXTENSION, SAVED_CARD_HANDLER, SHIPPING_EXTENSION, UCP_VERSION } from '@/lib/api/ucp';

/**
 * UCP checkouts (dev.ucp.shopping.checkout), the five operations behind the MCP tools
 * create_checkout, get_checkout, update_checkout, complete_checkout and cancel_checkout.
 *
 * A CHECKOUT IS ITS OWN BASKET. It carries line items, priced live like the cart, and
 * completing it buys exactly those and leaves the customer's website cart alone. That is
 * also what lets an assistant with only orders:read buy: it can't change the cart, but it
 * can build a checkout.
 *
 * NORTHBOUND CHARGES THE CARD ON FILE. The customer's saved cards appear as
 * payment.instruments under the store's own handler, camp.northbound.saved_card, carrying
 * display fields only; an assistant picks one by id, and never sends card details. No card
 * or no address saved is requires_escalation, with continue_url pointing at the page where
 * the customer adds one: no tool can do either for them.
 *
 * COMPLETING IS THE PURCHASE. With orders:write it places the order and answers completed.
 * With only orders:read the customer approves on their phone (lib/agentSession/
 * orderApprovals.ts): the checkout goes to complete_in_progress, carrying the code to show
 * them, and get_checkout moves it to completed with the order — or canceled, if they said
 * no or didn't answer.
 */

export { UCP_VERSION, SAVED_CARD_HANDLER, SHIPPING_EXTENSION, APPROVAL_EXTENSION };

/** UCP's default lifetime for a checkout. */
const CHECKOUT_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_LINES = 50;
const MAX_QUANTITY = 99;

export type UcpMessage = {
  type: 'error' | 'warning' | 'info';
  code: string;
  content: string;
  path?: string;
  severity?: 'recoverable' | 'requires_buyer_input' | 'requires_buyer_review' | 'unrecoverable';
};

/** A malformed request: the MCP layer answers it as invalid params, not as a checkout. */
export class UcpInputError extends Error {}

export type UcpContext = { session: AgentSession; origin: string };

type Line = { productId: number; quantity: number };

/** What an assistant may send in `checkout`, on create and update. */
export type CheckoutInput = {
  line_items?: unknown;
  payment?: unknown;
  [SHIPPING_EXTENSION]?: unknown;
};

// ---- reading the request --------------------------------------------------------------------

async function readLines(input: CheckoutInput): Promise<{ lines: Line[]; messages: UcpMessage[] }> {
  if (!Array.isArray(input.line_items)) throw new UcpInputError('checkout.line_items must be an array');
  if (input.line_items.length > MAX_LINES) throw new UcpInputError(`A checkout holds at most ${MAX_LINES} lines`);

  const messages: UcpMessage[] = [];
  const merged = new Map<number, number>();
  for (const [index, raw] of input.line_items.entries()) {
    const entry = raw as { item?: { id?: unknown }; quantity?: unknown } | null;
    const slug = entry?.item?.id;
    const quantity = entry?.quantity;
    if (typeof slug !== 'string' || !slug) throw new UcpInputError(`checkout.line_items[${index}].item.id must be a product slug`);
    if (!Number.isInteger(quantity) || (quantity as number) < 1 || (quantity as number) > MAX_QUANTITY) {
      throw new UcpInputError(`checkout.line_items[${index}].quantity must be a whole number from 1 to ${MAX_QUANTITY}`);
    }
    const [product] = await db.select({ id: products.id }).from(products).where(eq(products.slug, slug)).limit(1);
    if (!product) {
      messages.push({
        type: 'error', code: 'item_unavailable', severity: 'recoverable', path: `$.line_items[${index}]`,
        content: `Northbound has no product "${slug}". Find it with search_products and use its slug as item.id.`,
      });
      continue;
    }
    merged.set(product.id, Math.min(MAX_QUANTITY, (merged.get(product.id) ?? 0) + (quantity as number)));
  }
  return { lines: [...merged].map(([productId, quantity]) => ({ productId, quantity })), messages };
}

function readPaymentChoice(input: CheckoutInput): number | null {
  const instruments = (input.payment as { instruments?: unknown } | undefined)?.instruments;
  if (instruments === undefined) return null;
  if (!Array.isArray(instruments)) throw new UcpInputError('checkout.payment.instruments must be an array');
  const first = instruments[0] as { id?: unknown; handler_id?: unknown } | undefined;
  if (!first) return null;
  if (first.handler_id !== undefined && first.handler_id !== SAVED_CARD_HANDLER) {
    throw new UcpInputError(`Northbound only takes ${SAVED_CARD_HANDLER}: one of the customer's saved cards, by the id get_checkout lists`);
  }
  const match = typeof first.id === 'string' ? /^card_(\d+)$/.exec(first.id) : null;
  if (!match) throw new UcpInputError('checkout.payment.instruments[0].id must be a saved card id like "card_12", from get_checkout');
  return Number(match[1]);
}

function readAddressChoice(input: CheckoutInput): number | null {
  const shipping = input[SHIPPING_EXTENSION] as { address_id?: unknown } | undefined;
  if (shipping?.address_id === undefined || shipping.address_id === null) return null;
  if (!Number.isInteger(shipping.address_id)) throw new UcpInputError(`checkout["${SHIPPING_EXTENSION}"].address_id must be a saved address id`);
  return shipping.address_id as number;
}

// ---- the operations -------------------------------------------------------------------------

export async function createCheckout(ctx: UcpContext, input: CheckoutInput) {
  const { lines, messages } = await readLines(input);
  const addressId = readAddressChoice(input);
  const paymentMethodId = readPaymentChoice(input);
  await checkOwnership(ctx, addressId, paymentMethodId);

  const now = new Date();
  const quote = await quoteLines(lines);
  const [row] = await db.insert(ucpCheckouts).values({
    id: `chk_${randomBytes(16).toString('base64url')}`,
    customerId: ctx.session.customer.id,
    agentId: ctx.session.agent,
    state: 'open',
    lines: JSON.stringify(lines),
    addressId,
    paymentMethodId,
    quotedTotalCents: quote.totalCents,
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + CHECKOUT_TTL_MS),
  }).returning();
  return render(ctx, row, messages);
}

export async function getCheckout(ctx: UcpContext, id: string) {
  return render(ctx, await load(ctx, id));
}

/** Replaces the checkout's contents, as UCP's update does: what isn't sent goes back to the default. */
export async function updateCheckout(ctx: UcpContext, id: string, input: CheckoutInput) {
  const row = await load(ctx, id);
  if (row.state !== 'open') {
    return render(ctx, row, [notOpen(row)]);
  }
  const { lines, messages } = await readLines(input);
  const addressId = readAddressChoice(input);
  const paymentMethodId = readPaymentChoice(input);
  await checkOwnership(ctx, addressId, paymentMethodId);

  const quote = await quoteLines(lines);
  const [updated] = await db.update(ucpCheckouts)
    .set({ lines: JSON.stringify(lines), addressId, paymentMethodId, quotedTotalCents: quote.totalCents, updatedAt: new Date() })
    .where(eq(ucpCheckouts.id, row.id))
    .returning();
  return render(ctx, updated, messages);
}

export type CompleteResult =
  | { checkout: Awaited<ReturnType<typeof render>>; forbidden?: undefined }
  | { forbidden: true; checkout?: undefined };

/**
 * Places the order (orders:write), or asks the customer to approve it on their phone
 * (orders:read, when the store can). Called again with a checkout already past open, it
 * returns the checkout as it stands, so a retried call never buys twice.
 */
export async function completeCheckout(ctx: UcpContext, id: string, idempotencyKey: string): Promise<CompleteResult> {
  const row = await load(ctx, id);
  if (row.state !== 'open') return { checkout: await render(ctx, row) };

  const view = await evaluate(ctx, row);
  if (view.status !== 'ready_for_complete') return { checkout: await render(ctx, row) };

  // The total the assistant was last shown is the one it is committing to.
  if (view.quote.totalCents !== row.quotedTotalCents) {
    const [requoted] = await db.update(ucpCheckouts)
      .set({ quotedTotalCents: view.quote.totalCents, updatedAt: new Date() })
      .where(eq(ucpCheckouts.id, row.id)).returning();
    return {
      checkout: await render(ctx, requoted, [{
        type: 'error', code: 'price_changed', severity: 'recoverable', path: '$.totals',
        content: `The total changed from ${dollars(row.quotedTotalCents)} to ${dollars(view.quote.totalCents)}. `
          + 'Nothing was charged. Confirm the new total with the customer, then call complete_checkout again.',
      }]),
    };
  }

  const canBuy = ctx.session.scopes.includes('orders:write');
  if (!canBuy && !approvalsEnabled()) return { forbidden: true };

  const purchase = {
    addressId: view.address!.id,
    paymentMethodId: view.payment!.id,
    expectedTotalCents: row.quotedTotalCents,
    lines: view.lines,
  };

  try {
    if (canBuy) {
      const order = await placeOrder(row.customerId, { ...purchase, placedByAgent: row.agentId });
      const [done] = await db.update(ucpCheckouts)
        .set({ state: 'completed', orderNumber: order.orderNumber, completeKey: idempotencyKey, updatedAt: new Date() })
        .where(and(eq(ucpCheckouts.id, row.id), eq(ucpCheckouts.state, 'open'))).returning();
      return { checkout: await render(ctx, done ?? await load(ctx, id)) };
    }

    const approval = await requestApproval({ customer: ctx.session.customer, agent: row.agentId, ...purchase });
    const [waiting] = await db.update(ucpCheckouts)
      .set({ state: 'complete_in_progress', approvalId: approval.id, completeKey: idempotencyKey, updatedAt: new Date() })
      .where(and(eq(ucpCheckouts.id, row.id), eq(ucpCheckouts.state, 'open'))).returning();
    return { checkout: await render(ctx, waiting ?? await load(ctx, id)) };
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    return {
      checkout: await render(ctx, row, [{
        type: 'error', code: error.code, severity: 'recoverable',
        content: `${error.message}. Nothing was charged.`,
      }]),
    };
  }
}

export async function cancelCheckout(ctx: UcpContext, id: string) {
  const row = await load(ctx, id);
  if (row.state === 'complete_in_progress') {
    return render(ctx, row, [{
      type: 'error', code: 'complete_in_progress', severity: 'recoverable',
      content: 'The customer is being asked to approve this purchase and it can no longer be canceled here. Poll get_checkout for their answer.',
    }]);
  }
  if (row.state !== 'open') return render(ctx, row);
  const now = new Date();
  const [canceled] = await db.update(ucpCheckouts)
    .set({ state: 'canceled', updatedAt: now, expiresAt: now })
    .where(and(eq(ucpCheckouts.id, row.id), eq(ucpCheckouts.state, 'open'))).returning();
  return render(ctx, canceled ?? await load(ctx, id));
}

// ---- state ----------------------------------------------------------------------------------

/** Only the assistant that created a checkout, for that customer, can see it. */
async function load(ctx: UcpContext, id: string): Promise<UcpCheckout> {
  const [row] = await db.select().from(ucpCheckouts)
    .where(and(
      eq(ucpCheckouts.id, id),
      eq(ucpCheckouts.customerId, ctx.session.customer.id),
      eq(ucpCheckouts.agentId, ctx.session.agent),
    )).limit(1);
  if (!row) throw new NotFoundError('Checkout');
  return row;
}

async function checkOwnership(ctx: UcpContext, addressId: number | null, paymentMethodId: number | null) {
  const customerId = ctx.session.customer.id;
  if (addressId !== null && !(await listAddresses(customerId)).some((a) => a.id === addressId)) {
    throw new UcpInputError(`Address ${addressId} is not one of the customer's saved addresses`);
  }
  if (paymentMethodId !== null && !(await listPaymentMethods(customerId)).some((m) => m.id === paymentMethodId)) {
    throw new UcpInputError(`card_${paymentMethodId} is not one of the customer's saved cards`);
  }
}

function notOpen(row: UcpCheckout): UcpMessage {
  return {
    type: 'error', code: 'checkout_not_open', severity: 'unrecoverable',
    content: row.state === 'complete_in_progress'
      ? 'This checkout is waiting for the customer to approve it and can no longer be changed.'
      : 'This checkout is finished and can no longer be changed. Create a new one.',
  };
}

/**
 * Moves the checkout on from what has happened elsewhere: it expired, or the customer
 * answered on their phone. Returns the row as it now stands.
 */
async function settle(ctx: UcpContext, row: UcpCheckout): Promise<UcpCheckout> {
  const now = new Date();
  if (row.state === 'open' && row.expiresAt <= now) {
    return finish(row, { state: 'canceled', cancelCode: 'expired', cancelReason: 'This checkout expired. Create a new one.' });
  }
  if (row.state !== 'complete_in_progress' || !row.approvalId) return row;

  const approval = await checkApproval(row.approvalId, { customerId: row.customerId, agent: row.agentId });
  switch (approval.status) {
    case 'approved':
      return finish(row, { state: 'completed', orderNumber: approval.orderNumber });
    case 'denied':
      return finish(row, { state: 'canceled', cancelCode: 'buyer_declined', cancelReason: 'The customer declined this purchase in the Northbound app. Nothing was bought.' });
    case 'expired':
      return finish(row, { state: 'canceled', cancelCode: 'approval_expired', cancelReason: 'The customer did not approve this purchase in time. Nothing was bought.' });
    case 'failed':
      return finish(row, {
        state: 'canceled',
        cancelCode: approval.failure ?? 'order_failed',
        cancelReason: approval.failureDescription ?? 'The order could not be placed. Nothing was bought.',
      });
    default:
      return row;
  }
}

async function finish(row: UcpCheckout, values: Partial<UcpCheckout>): Promise<UcpCheckout> {
  const now = new Date();
  const [updated] = await db.update(ucpCheckouts)
    .set({ ...values, updatedAt: now, ...(values.state === 'canceled' ? { expiresAt: now } : {}) })
    .where(and(eq(ucpCheckouts.id, row.id), eq(ucpCheckouts.state, row.state))).returning();
  if (updated) return updated;
  const [current] = await db.select().from(ucpCheckouts).where(eq(ucpCheckouts.id, row.id));
  return current;
}

/** The UCP status of an open checkout, and why. */
async function evaluate(ctx: UcpContext, row: UcpCheckout) {
  const lines = JSON.parse(row.lines) as Line[];
  const customerId = ctx.session.customer.id;
  const [quote, addresses, payments] = await Promise.all([
    quoteLines(lines),
    listAddresses(customerId),
    listPaymentMethods(customerId),
  ]);

  const address: Address | undefined = row.addressId !== null
    ? addresses.find((a) => a.id === row.addressId)
    : addresses.find((a) => a.isDefault) ?? addresses[0];
  const payment: PaymentMethod | undefined = row.paymentMethodId !== null
    ? payments.find((m) => m.id === row.paymentMethodId)
    : payments.find((m) => m.isDefault) ?? payments[0];

  const messages: UcpMessage[] = [];
  if (quote.items.length === 0) {
    messages.push({ type: 'error', code: 'missing_line_items', severity: 'recoverable', path: '$.line_items', content: 'Add at least one product with update_checkout.' });
  }
  quote.items.forEach((line, index) => {
    if (!line.isActive) {
      messages.push({ type: 'error', code: 'item_unavailable', severity: 'recoverable', path: `$.line_items[${index}]`, content: `${line.name} is no longer available. Remove it.` });
    } else if (line.quantity > line.stockQty) {
      messages.push({
        type: 'error', code: 'out_of_stock', severity: 'recoverable', path: `$.line_items[${index}].quantity`,
        content: line.stockQty === 0 ? `${line.name} is out of stock.` : `Only ${line.stockQty} of ${line.name} left.`,
      });
    }
  });

  let continueUrl: string | undefined;
  if (!address) {
    messages.push({
      type: 'error', code: 'missing_shipping_address', severity: 'requires_buyer_input', path: `$["${SHIPPING_EXTENSION}"]`,
      content: 'The customer has no saved shipping address. Ask them to add one at continue_url, then get_checkout again.',
    });
    continueUrl = `${ctx.origin}/account/addresses`;
  }
  if (!payment) {
    messages.push({
      type: 'error', code: 'missing_payment_method', severity: 'requires_buyer_input', path: '$.payment',
      content: 'The customer has no saved card. Ask them to add one at continue_url themselves, then get_checkout again. Never ask for card details.',
    });
    continueUrl ??= addPaymentMethodUrl(ctx.origin);
  }

  const recoverable = messages.some((m) => m.severity === 'recoverable');
  const status: 'incomplete' | 'requires_escalation' | 'ready_for_complete' =
    recoverable ? 'incomplete' : continueUrl ? 'requires_escalation' : 'ready_for_complete';

  return {
    lines: quote.items.map(({ productId, quantity }) => ({ productId, quantity })),
    quote, addresses, payments, address, payment, messages, status,
    continueUrl: status === 'requires_escalation' ? continueUrl : undefined,
  };
}

// ---- the Checkout object --------------------------------------------------------------------

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function totals(t: { subtotalCents: number; shippingCents: number; taxCents: number; totalCents: number }) {
  return [
    { type: 'subtotal', amount: t.subtotalCents },
    { type: 'fulfillment', amount: t.shippingCents, display_text: t.shippingCents ? 'Standard shipping' : 'Free shipping' },
    { type: 'tax', amount: t.taxCents },
    { type: 'total', amount: t.totalCents },
  ];
}

function instruments(payments: PaymentMethod[], selected?: PaymentMethod) {
  return payments.map((m) => ({
    id: `card_${m.id}`,
    handler_id: SAVED_CARD_HANDLER,
    type: 'card',
    display: { brand: m.brand, last_digits: m.last4, expiry_month: m.expMonth, expiry_year: m.expYear },
    ...(selected?.id === m.id ? { selected: true } : {}),
  }));
}

/** The UCP Checkout object for this row, after moving it on from anything that has happened. */
export async function render(ctx: UcpContext, original: UcpCheckout, extra: UcpMessage[] = []) {
  const row = await settle(ctx, original);
  const { customer } = ctx.session;
  const [firstName, ...rest] = customer.name.trim().split(/\s+/);
  const base = {
    ucp: { version: UCP_VERSION, capabilities: { 'dev.ucp.shopping.checkout': [{ version: UCP_VERSION }] } },
    id: row.id,
    currency: 'USD',
    buyer: { email: customer.email, first_name: firstName, ...(rest.length ? { last_name: rest.join(' ') } : {}) },
    links: [] as Array<{ type: string; url: string }>,
  };

  // Completed: what was bought, from the order itself, not today's prices.
  if (row.state === 'completed' && row.orderNumber !== null) {
    const order = await getOrder(row.customerId, row.orderNumber);
    return {
      ...base,
      status: 'completed' as const,
      line_items: order.items.map((item) => ({
        id: `li_${item.productId}`,
        item: { id: String(item.productId), title: item.nameSnapshot, price: item.unitPriceCents },
        quantity: item.quantity,
        totals: [{ type: 'subtotal', amount: item.lineTotalCents }, { type: 'total', amount: item.lineTotalCents }],
      })),
      totals: totals(order),
      payment: { instruments: instruments([order.paymentMethod], order.paymentMethod) },
      [SHIPPING_EXTENSION]: { address_id: order.address.id, address: addressShape(order.address) },
      messages: extra,
      order: { id: String(order.orderNumber), permalink_url: `${ctx.origin}/orders/${order.orderNumber}`, label: `Order ${order.orderNumber}` },
      expires_at: row.expiresAt.toISOString(),
    };
  }

  const view = await evaluate(ctx, row);
  const lineItems = view.quote.items.map((line) => ({
    id: `li_${line.productId}`,
    item: { id: line.slug, title: line.name, price: line.unitPriceCents, image_url: `${ctx.origin}${line.imagePath}` },
    quantity: line.quantity,
    totals: [{ type: 'subtotal', amount: line.lineTotalCents }, { type: 'total', amount: line.lineTotalCents }],
  }));
  const common = {
    ...base,
    line_items: lineItems,
    totals: totals(view.quote),
    payment: { instruments: instruments(view.payments, view.payment) },
    [SHIPPING_EXTENSION]: {
      address_id: view.address?.id ?? null,
      ...(view.address ? { address: addressShape(view.address) } : {}),
      available: view.addresses.map(addressShape),
    },
    expires_at: row.expiresAt.toISOString(),
  };

  if (row.state === 'canceled') {
    return {
      ...common,
      status: 'canceled' as const,
      messages: [
        ...(row.cancelCode ? [{ type: 'error' as const, code: row.cancelCode, severity: 'unrecoverable' as const, content: row.cancelReason ?? 'Nothing was bought.' }] : []),
        ...extra,
      ],
    };
  }

  if (row.state === 'complete_in_progress' && row.approvalId) {
    const approval = await checkApproval(row.approvalId, { customerId: row.customerId, agent: row.agentId });
    const retryAfter = Math.max(1, Math.ceil((approval.nextPollAt.getTime() - Date.now()) / 1000));
    return {
      ...common,
      status: 'complete_in_progress' as const,
      messages: [
        {
          type: 'info' as const, code: 'buyer_approval_pending',
          content: `The customer has been asked to approve "${approval.bindingMessage}" in the Northbound app on their phone. `
            + `Show them the code ${approval.code} so they can check it matches, then call get_checkout again in ${retryAfter} seconds.`,
        },
        ...extra,
      ],
      [APPROVAL_EXTENSION]: {
        code: approval.code,
        message: approval.bindingMessage,
        expires_at: approval.expiresAt.toISOString(),
        retry_after_seconds: retryAfter,
      },
    };
  }

  return {
    ...common,
    status: view.status,
    messages: [...extra, ...view.messages],
    ...(view.continueUrl ? { continue_url: view.continueUrl } : {}),
  };
}
