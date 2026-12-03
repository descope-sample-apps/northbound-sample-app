import { jsonResponse, publicOrigin } from '@/lib/api/bearer';
import { withCustomer } from '@/lib/api/appBearer';
import { cartShape } from '@/lib/api/shapes';
import { getCart } from '@/lib/services/cart';

export const dynamic = 'force-dynamic';

/**
 * The customer's cart: the same one they see on /cart, and the one their assistants add to.
 */
export const GET = withCustomer(async (request, session) => {
  const cart = await getCart({ customerId: session.customer.id });
  return jsonResponse({ cart: cartShape(cart, publicOrigin(request)) });
});
