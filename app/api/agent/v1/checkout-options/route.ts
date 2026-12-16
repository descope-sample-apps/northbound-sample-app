import { withAgent, jsonResponse, publicOrigin } from '@/lib/api/bearer';
import { addPaymentMethodUrl, addressShape, paymentMethodShape } from '@/lib/api/shapes';
import { listAddresses } from '@/lib/services/addresses';
import { listPaymentMethods } from '@/lib/services/paymentMethods';

export const dynamic = 'force-dynamic';

/**
 * The saved addresses and cards an order may be placed against.
 *
 * Read only. Addresses can be added and changed through /addresses with orders:write.
 * Cards never can: an assistant gets `add_payment_method_url` to hand to the customer,
 * who adds the card on the website themselves. Agent Edge blocks that page to agents,
 * and no endpoint accepts card details, so a card number never passes through one.
 *
 * Cards are brand, last four and expiry. The table holds nothing else to send.
 */
export const GET = withAgent('read', async (request, session) => {
  const customerId = session.customer.id;
  const [addresses, paymentMethods] = await Promise.all([
    listAddresses(customerId),
    listPaymentMethods(customerId),
  ]);

  return jsonResponse({
    acting_for: session.email,
    actor: session.agent,
    // What POST /orders uses when address_id or payment_method_id is left out.
    addresses: addresses.map(addressShape),
    payment_methods: paymentMethods.map(paymentMethodShape),
    add_payment_method_url: addPaymentMethodUrl(publicOrigin(request)),
  });
});
