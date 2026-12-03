import { jsonResponse } from '@/lib/api/bearer';
import { withCustomer } from '@/lib/api/appBearer';
import { addressShape } from '@/lib/api/shapes';
import { listAddresses } from '@/lib/services/addresses';

export const dynamic = 'force-dynamic';

/** The customer's saved addresses, as /account/addresses lists them. */
export const GET = withCustomer(async (_request, session) => {
  const addresses = await listAddresses(session.customer.id);
  return jsonResponse({ addresses: addresses.map(addressShape) });
});
