import { jsonResponse } from '@/lib/api/bearer';
import { withCustomer } from '@/lib/api/appBearer';
import { paymentMethodShape } from '@/lib/api/shapes';
import { listPaymentMethods } from '@/lib/services/paymentMethods';

export const dynamic = 'force-dynamic';

/**
 * The customer's saved cards, as /account/payment-methods lists them: brand, last four,
 * expiry and the holder's name. The table holds nothing more of a card to send.
 */
export const GET = withCustomer(async (_request, session) => {
  const cards = await listPaymentMethods(session.customer.id);
  return jsonResponse({
    payment_methods: cards.map((card) => ({ ...paymentMethodShape(card), holder_name: card.holderName })),
  });
});
