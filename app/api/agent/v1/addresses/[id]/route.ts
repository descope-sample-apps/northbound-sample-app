import { withAgent, readJson, badRequest, jsonResponse } from '@/lib/api/bearer';
import { addressShape } from '@/lib/api/shapes';
import { addressFromBody } from '@/lib/api/addressBody';
import { listAddresses, upsertAddress } from '@/lib/services/addresses';
import { NotFoundError } from '@/lib/services/errors';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/**
 * Changes one saved address: only the fields sent, the rest kept. `is_default: true`
 * makes it the address orders ship to by default.
 *
 * Someone else's address, or no such id, is 404 — never 403, which would confirm the
 * address exists. There is deliberately no DELETE: the customer removes addresses
 * themselves, and an assistant that wants a different one can add it.
 */
export const PATCH = withAgent<Context>('write', async (request, session, { params }) => {
  const body = await readJson(request);
  if (!body) return badRequest('The request body must be a JSON object.');

  const { id } = await params;
  const customerId = session.customer.id;
  const existing = (await listAddresses(customerId)).find((a) => a.id === Number(id));
  if (!existing) throw new NotFoundError('Address');

  const address = await upsertAddress(customerId, { ...addressFromBody(body, existing), id: existing.id });
  return jsonResponse({ acting_for: session.email, actor: session.agent, address: addressShape(address) });
});
