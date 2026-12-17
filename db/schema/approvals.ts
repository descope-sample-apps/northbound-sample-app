import { sqliteTable, integer, text, index } from 'drizzle-orm/sqlite-core';
import { customers } from './customers';
import { addresses, paymentMethods } from './account';

/**
 * A purchase an assistant asked to make, waiting on the customer's phone.
 *
 * An assistant whose token only has orders:read can't place an order, but it can ask. The
 * store then starts a Descope CIBA request as its own client, the customer approves or
 * denies it in the Northbound app, and the order is placed from this row — never from
 * whatever the cart holds by then. See lib/agentSession/orderApprovals.ts.
 *
 * WHAT WAS ASKED IS FROZEN HERE. `items` is the cart as it stood when the request was made
 * (product, quantity, name and unit price), with the total, address and card. Placing it
 * later checks the cart still holds exactly these lines at exactly this total, so nothing
 * the assistant does after the customer said yes can change what they said yes to.
 *
 * No token is stored. The CIBA token is checked once, when it arrives, and dropped; only
 * the `sub` it named is kept, as the record of who approved.
 */
export const orderApprovals = sqliteTable('order_approvals', {
  /** Unguessable: it is the handle the assistant polls with. */
  id: text('id').primaryKey(),
  customerId: integer('customer_id').notNull().references(() => customers.id),
  /** The token's azp: only the assistant that asked can poll it. */
  agentId: text('agent_id').notNull(),

  status: text('status', {
    enum: ['pending', 'placing', 'approved', 'denied', 'expired', 'failed'],
  }).notNull(),

  /** Descope's handle for the CIBA request. Useless without the store's client secret. */
  authReqId: text('auth_req_id').notNull(),
  /** The code the customer sees on their phone and the assistant shows them. */
  code: text('code').notNull(),
  bindingMessage: text('binding_message').notNull(),

  /**
   * What the approval buys. `cart`: the customer's cart, which must still hold exactly
   * `items` when it is placed (POST /orders). `lines`: `items` themselves, leaving the cart
   * alone (a UCP checkout, lib/agentSession/ucp).
   */
  source: text('source', { enum: ['cart', 'lines'] }).notNull().default('cart'),
  /** JSON: [{ productId, quantity, name, unitPriceCents }], in cart order. */
  items: text('items').notNull(),
  totalCents: integer('total_cents').notNull(),
  addressId: integer('address_id').notNull().references(() => addresses.id),
  paymentMethodId: integer('payment_method_id').notNull().references(() => paymentMethods.id),

  /** Seconds between token polls. Grows by 5 each time Descope says slow_down. */
  intervalSeconds: integer('interval_seconds').notNull(),
  /** Descope is not asked again before this, however often the assistant polls. */
  nextPollAt: integer('next_poll_at', { mode: 'timestamp' }).notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  decidedAt: integer('decided_at', { mode: 'timestamp' }),

  /** Set once approved and placed. */
  orderNumber: integer('order_number'),
  /** The approving token's sub. */
  approvedBy: text('approved_by'),
  /** Set when status is failed: a short code, then a sentence for the assistant. */
  failure: text('failure'),
  failureDescription: text('failure_description'),
}, (t) => [index('order_approvals_customer_idx').on(t.customerId)]);

export type OrderApproval = typeof orderApprovals.$inferSelect;

/**
 * A UCP checkout (dev.ucp.shopping.checkout), created by an assistant over the MCP server.
 *
 * It carries its own line items and never touches the customer's website cart: completing
 * it buys exactly these lines. Its UCP status is mostly derived when it is read (incomplete,
 * requires_escalation or ready_for_complete, from what it holds and what the customer has
 * saved), so only the states that are facts are stored: open, complete_in_progress (waiting
 * on the customer's phone, `approvalId`), completed (`orderNumber`) and canceled.
 */
export const ucpCheckouts = sqliteTable('ucp_checkouts', {
  id: text('id').primaryKey(),
  customerId: integer('customer_id').notNull().references(() => customers.id),
  /** The token's azp. Only that assistant sees the checkout, and the order records it. */
  agentId: text('agent_id').notNull(),
  state: text('state', { enum: ['open', 'complete_in_progress', 'completed', 'canceled'] }).notNull(),

  /** JSON: [{ productId, quantity }]. */
  lines: text('lines').notNull(),
  /** Null means the customer's default, read when the checkout is. */
  addressId: integer('address_id').references(() => addresses.id),
  paymentMethodId: integer('payment_method_id').references(() => paymentMethods.id),
  /**
   * The total the assistant was last shown. Completing charges this or nothing: a price
   * that moved in between comes back as a message, with the new total to confirm.
   */
  quotedTotalCents: integer('quoted_total_cents').notNull(),

  approvalId: text('approval_id').references(() => orderApprovals.id),
  orderNumber: integer('order_number'),
  /** When canceled other than by the assistant: why, as a UCP message code and sentence. */
  cancelCode: text('cancel_code'),
  cancelReason: text('cancel_reason'),
  /** The idempotency-key complete_checkout was first called with. */
  completeKey: text('complete_key'),

  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
}, (t) => [index('ucp_checkouts_customer_idx').on(t.customerId)]);

export type UcpCheckout = typeof ucpCheckouts.$inferSelect;
