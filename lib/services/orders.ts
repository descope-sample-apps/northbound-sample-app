import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import {
  addresses, carts, cartItems, orders, orderItems, paymentMethods, products,
  type Address, type Order, type OrderItem, type PaymentMethod, type Product,
} from '@/db/schema';
import { calcTotals } from '@/lib/money';
import { withWriteLock } from './writeLock';
import {
  CartChangedError, NotFoundError, OutOfStockError, OwnershipError, PriceChangedError, ValidationError,
} from './errors';

/** Seeded history runs 10225–10240, so the first order placed is 10241. */
export const START_ORDER_NUMBER = 10_241;

const PlaceOrderSchema = z.object({
  addressId: z.number().int().positive(),
  paymentMethodId: z.number().int().positive(),
  /**
   * The total the customer was shown. When present it is enforced, so a price
   * that moved between the cart page and the confirm button fails loudly
   * instead of quietly charging a different number.
   */
  expectedTotalCents: z.number().int().nonnegative().optional(),
  /** The AI agent placing the order for the customer, if one is. */
  placedByAgent: z.string().min(1).optional(),
  /**
   * The exact lines the customer approved, when they approved a snapshot rather than
   * pressing the button themselves (lib/agentSession/orderApprovals.ts). Checked inside the
   * same transaction that charges, so the cart cannot change between the check and the
   * charge.
   */
  expectedLines: z.array(z.object({
    productId: z.number().int().positive(),
    quantity: z.number().int().positive(),
  })).optional(),
  /**
   * Buy exactly these lines instead of the cart, and leave the cart alone. A UCP checkout
   * carries its own items (lib/agentSession/ucp), so completing one must neither buy what
   * else is in the customer's cart nor empty it.
   */
  lines: z.array(z.object({
    productId: z.number().int().positive(),
    quantity: z.number().int().positive(),
  })).min(1).optional(),
});

export type PlaceOrderInput = z.input<typeof PlaceOrderSchema>;
export type OrderSummary = Order & { itemCount: number };
export type OrderDetail = Order & {
  items: OrderItem[];
  address: Address;
  paymentMethod: PaymentMethod;
};

export async function placeOrder(
  customerId: number,
  rawInput: PlaceOrderInput,
): Promise<Order> {
  const parsed = PlaceOrderSchema.safeParse(rawInput);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0].message);
  const input = parsed.data;

  // Serialized by withWriteLock: SQLite permits one writer at a time, so two
  // unrelated checkouts contend for the lock even when they share no row, and a
  // contended transaction cannot be retried. See lib/services/writeLock.ts.
  return withWriteLock(() => db.transaction(async (tx) => {
    let cartId: number | null = null;
    let lines: Array<{ quantity: number; product: Product }>;

    if (input.lines) {
      if (new Set(input.lines.map((line) => line.productId)).size !== input.lines.length) {
        throw new ValidationError('Each product may appear only once');
      }
      const found = await tx.select().from(products)
        .where(inArray(products.id, input.lines.map((line) => line.productId)));
      lines = input.lines.map((line) => {
        const product = found.find((p) => p.id === line.productId);
        if (!product) throw new ValidationError('A product in this order no longer exists');
        return { quantity: line.quantity, product };
      });
    } else {
      const [cart] = await tx.select().from(carts)
        .where(eq(carts.customerId, customerId)).limit(1);
      if (!cart) throw new ValidationError('Your cart is empty');
      cartId = cart.id;

      const rows = await tx
        .select({ item: cartItems, product: products })
        .from(cartItems)
        .innerJoin(products, eq(cartItems.productId, products.id))
        .where(eq(cartItems.cartId, cart.id))
        .orderBy(cartItems.id);
      lines = rows.map(({ item, product }) => ({ quantity: item.quantity, product }));

      if (lines.length === 0) throw new ValidationError('Your cart is empty');

      if (input.expectedLines && !sameLines(
        input.expectedLines,
        lines.map(({ quantity, product }) => ({ productId: product.id, quantity })),
      )) {
        throw new CartChangedError();
      }
    }

    // Ownership: both references are looked up SCOPED BY customerId. Checking
    // ownership by fetching the row and then comparing would be a check someone
    // could later delete; scoping the query makes it structural.
    const [address] = await tx.select().from(addresses)
      .where(and(eq(addresses.id, input.addressId), eq(addresses.customerId, customerId)))
      .limit(1);
    if (!address) throw new OwnershipError('Address');

    const [payment] = await tx.select().from(paymentMethods)
      .where(and(
        eq(paymentMethods.id, input.paymentMethodId),
        eq(paymentMethods.customerId, customerId),
      ))
      .limit(1);
    if (!payment) throw new OwnershipError('Payment method');

    // Re-validate every line against CURRENT catalog state. A product can go
    // inactive or sell out between being added and this checkout, and the
    // customer deserves to be told which one rather than shown a 500.
    for (const { quantity, product } of lines) {
      if (!product.isActive) {
        throw new ValidationError(`${product.name} is no longer available`);
      }
      if (quantity > product.stockQty) {
        throw new OutOfStockError(product.name, product.stockQty);
      }
    }

    const subtotalCents = lines.reduce(
      (sum, { quantity, product }) => sum + product.priceCents * quantity,
      0,
    );
    const totals = calcTotals(subtotalCents);

    if (
      input.expectedTotalCents !== undefined &&
      input.expectedTotalCents !== totals.totalCents
    ) {
      throw new PriceChangedError(input.expectedTotalCents, totals.totalCents);
    }

    for (const { quantity, product } of lines) {
      // Relative UPDATE with a guard, not read-then-write. The guard is what
      // keeps this correct on an engine without SQLite's single-writer lock —
      // DATABASE_URL is documented as repointable at hosted libsql, where a
      // lost update would oversell silently rather than failing loudly.
      const updated = await tx.update(products)
        .set({ stockQty: sql`${products.stockQty} - ${quantity}` })
        .where(and(
          eq(products.id, product.id),
          gte(products.stockQty, quantity),
        ))
        .returning({ id: products.id });

      if (updated.length === 0) {
        throw new OutOfStockError(product.name, product.stockQty);
      }
    }

    // orders.order_number is UNIQUE. If two transactions ever computed the same
    // max+1, the second insert fails and its whole transaction rolls back, so
    // two orders can never share a number even under contention.
    const [{ maxNumber }] = await tx
      .select({ maxNumber: sql<number | null>`max(${orders.orderNumber})` })
      .from(orders);

    const orderNumber = maxNumber === null ? START_ORDER_NUMBER : Number(maxNumber) + 1;

    const [order] = await tx.insert(orders).values({
      orderNumber,
      customerId,
      status: 'placed',
      placedAt: new Date(),
      subtotalCents: totals.subtotalCents,
      taxCents: totals.taxCents,
      shippingCents: totals.shippingCents,
      totalCents: totals.totalCents,
      shippingAddressId: address.id,
      paymentMethodId: payment.id,
      placedByAgent: input.placedByAgent ?? null,
    }).returning();

    await tx.insert(orderItems).values(lines.map(({ quantity, product }) => ({
      orderId: order.id,
      productId: product.id,
      nameSnapshot: product.name,
      unitPriceCents: product.priceCents,
      quantity,
      lineTotalCents: product.priceCents * quantity,
    })));

    // Only a cart checkout empties the cart. Explicit lines were never in it.
    if (cartId !== null) await tx.delete(cartItems).where(eq(cartItems.cartId, cartId));

    return order;
  }));
}

/** Whether two baskets hold the same products in the same quantities, in any order. */
function sameLines(
  expected: Array<{ productId: number; quantity: number }>,
  actual: Array<{ productId: number; quantity: number }>,
): boolean {
  if (expected.length !== actual.length) return false;
  const wanted = new Map(expected.map((line) => [line.productId, line.quantity]));
  return actual.every((line) => wanted.get(line.productId) === line.quantity);
}

export async function listOrders(
  customerId: number,
  options: { limit?: number; placedByAgent?: string } = {},
): Promise<OrderSummary[]> {
  // A join plus GROUP BY rather than a correlated subquery: the subquery form
  // silently failed to correlate and summed every order's items into each row.
  const rows = await db
    .select({
      order: orders,
      itemCount: sql<number>`coalesce(sum(${orderItems.quantity}), 0)`,
    })
    .from(orders)
    .leftJoin(orderItems, eq(orderItems.orderId, orders.id))
    // customerId is never dropped from the filter: placedByAgent narrows a customer's
    // own orders, it does not select across customers. An agent id arriving in a query
    // string is untrusted, and on its own would read another customer's history.
    .where(
      options.placedByAgent
        ? and(eq(orders.customerId, customerId), eq(orders.placedByAgent, options.placedByAgent))
        : eq(orders.customerId, customerId),
    )
    .groupBy(orders.id)
    .orderBy(desc(orders.orderNumber))
    .limit(options.limit ?? 50);

  return rows.map((row) => ({ ...row.order, itemCount: Number(row.itemCount) }));
}

export async function getOrder(
  customerId: number,
  orderNumber: number,
): Promise<OrderDetail> {
  // NaN reaches here whenever a route param was not a number. Reject it before
  // it becomes a confusing database comparison.
  if (!Number.isInteger(orderNumber)) throw new NotFoundError('Order');

  // Scoped by customerId, and NOT FOUND rather than FORBIDDEN on a miss:
  // returning 403 would confirm that someone else's order exists.
  const [order] = await db.select().from(orders)
    .where(and(eq(orders.orderNumber, orderNumber), eq(orders.customerId, customerId)))
    .limit(1);
  if (!order) throw new NotFoundError('Order');

  const items = await db.select().from(orderItems)
    .where(eq(orderItems.orderId, order.id))
    .orderBy(orderItems.id);

  const [address] = await db.select().from(addresses)
    .where(eq(addresses.id, order.shippingAddressId));
  const [paymentMethod] = await db.select().from(paymentMethods)
    .where(eq(paymentMethods.id, order.paymentMethodId));

  return { ...order, items, address, paymentMethod };
}
