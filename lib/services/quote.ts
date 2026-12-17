import { inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import { products } from '@/db/schema';
import { calcTotals } from '@/lib/money';
import type { CartLine, CartView } from './cart';

/**
 * Prices a list of lines the way getCart prices a cart: live catalog prices, the same
 * totals, the same line shape. For orders that are not the customer's cart — a UCP checkout
 * carries its own items — so they are quoted by exactly the rules the cart is.
 *
 * Lines naming a product that does not exist are left out and returned in `missing`, so
 * the caller can say which one rather than failing the whole quote.
 */
export async function quoteLines(
  lines: Array<{ productId: number; quantity: number }>,
): Promise<CartView & { missing: number[] }> {
  const ids = lines.map((line) => line.productId);
  const found = ids.length ? await db.select().from(products).where(inArray(products.id, ids)) : [];

  const items: CartLine[] = [];
  const missing: number[] = [];
  for (const line of lines) {
    const product = found.find((p) => p.id === line.productId);
    if (!product) {
      missing.push(line.productId);
      continue;
    }
    items.push({
      productId: product.id,
      slug: product.slug,
      name: product.name,
      imagePath: product.imagePath,
      unitPriceCents: product.priceCents,
      quantity: line.quantity,
      lineTotalCents: product.priceCents * line.quantity,
      stockQty: product.stockQty,
      isActive: product.isActive,
    });
  }

  const subtotal = items.reduce((sum, line) => sum + line.lineTotalCents, 0);
  return { items, missing, ...calcTotals(subtotal) };
}
