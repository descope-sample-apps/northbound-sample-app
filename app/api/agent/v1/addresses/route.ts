import { withAgent, readJson, badRequest, jsonResponse } from '@/lib/api/bearer';
import { addressShape } from '@/lib/api/shapes';
import { addressFromBody } from '@/lib/api/addressBody';
import { listAddresses, upsertAddress } from '@/lib/services/addresses';

export const dynamic = 'force-dynamic';

/** The customer's saved shipping addresses, the default first. */
export const GET = withAgent('read', async (_request, session) => {
  const addresses = await listAddresses(session.customer.id);
  return jsonResponse({
    acting_for: session.email,
    actor: session.agent,
    addresses: addresses.map(addressShape),
  });
});

/**
 * Saves a new shipping address, so an assistant can ship an order somewhere the customer
 * just told it about without sending them to the website.
 *
 * orders:write, the scope that places orders: an address is where an order goes, and the
 * customer approved this assistant to order for them. It is reversible — the customer can
 * edit or remove it on the website — and nothing here touches payment methods, which an
 * assistant never handles (see GET /checkout-options for the link the customer uses).
 *
 * A customer's first address becomes their default, since an order with no address_id
 * ships to the default and there would otherwise be none. That holds even when the
 * request sends `is_default: false` — honouring it would leave the customer with no
 * default at all, which is not a state the rest of the API is written for.
 */
export const POST = withAgent('write', async (request, session) => {
  const body = await readJson(request);
  if (!body) return badRequest('The request body must be a JSON object.');
  if (body.id !== undefined) return badRequest('Send no id: use PATCH /addresses/{id} to change one.');

  const customerId = session.customer.id;
  const input = addressFromBody(body);
  if (input.isDefault !== true && (await listAddresses(customerId)).length === 0) {
    input.isDefault = true;
  }

  const address = await upsertAddress(customerId, input);
  return jsonResponse({ acting_for: session.email, actor: session.agent, address: addressShape(address) }, 201);
});
