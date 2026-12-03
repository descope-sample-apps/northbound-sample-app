import { badRequest, jsonResponse, publicOrigin, readJson } from '@/lib/api/bearer';
import { withCustomer } from '@/lib/api/appBearer';
import { cartShape } from '@/lib/api/shapes';
import { addToCart, getCart, updateCartItem } from '@/lib/services/cart';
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

  // Throws NotFoundError for an unknown slug, which withCustomer turns into a 404.
  const product = await getProductBySlug(slug);
  const owner = { customerId: session.customer.id };
  const existing = (await getCart(owner)).items.find((line) => line.slug === slug);
  if (existing) {
    await updateCartItem(owner, product.id, quantity);
  } else if (quantity > 0) {
    await addToCart(owner, product.id, quantity);
  }

  return jsonResponse({ cart: cartShape(await getCart(owner), publicOrigin(request)) });
});
