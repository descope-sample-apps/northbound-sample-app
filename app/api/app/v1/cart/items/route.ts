import { badRequest, jsonResponse, publicOrigin, readJson } from '@/lib/api/bearer';
import { withCustomer } from '@/lib/api/appBearer';
import { cartShape } from '@/lib/api/shapes';
import { getCart, removeFromCart, setCartItem } from '@/lib/services/cart';
import { getProductBySlug } from '@/lib/services/catalog';

export const dynamic = 'force-dynamic';

/**
 * Sets how many of one product the cart holds (0 removes it), and answers with the whole
 * cart. Set rather than add, as on the agent API, so a retried tap doesn't double up.
 */
export const POST = withCustomer(async (request, session) => {
  const body = await readJson(request);
  if (!body) return badRequest('The request body must be a JSON object.');

  const { slug, quantity } = body;
  if (typeof slug !== 'string' || !slug) return badRequest('slug must be a product slug.');
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 0) {
    return badRequest('quantity must be a whole number of 0 or more.');
  }

  const owner = { customerId: session.customer.id };
  if (quantity === 0) {
    // Found by the cart line, not the catalog, so a product taken off sale can still be removed.
    // Removing what isn't in the cart is already true: nothing to do.
    const line = (await getCart(owner)).items.find((item) => item.slug === slug);
    if (line) await removeFromCart(owner, line.productId);
  } else {
    // Throws NotFoundError for an unknown or inactive slug, which withCustomer turns into a 404.
    const product = await getProductBySlug(slug);
    await setCartItem(owner, product.id, quantity);
  }

  return jsonResponse({ cart: cartShape(await getCart(owner), publicOrigin(request)) });
});
