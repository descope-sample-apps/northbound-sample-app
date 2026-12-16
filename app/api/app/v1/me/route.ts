import { badRequest, jsonResponse, readJson } from '@/lib/api/bearer';
import { withCustomer } from '@/lib/api/appBearer';
import { getProfile, updateProfile } from '@/lib/services/profile';

export const dynamic = 'force-dynamic';

async function profileBody(customerId: number) {
  const profile = await getProfile(customerId);
  return {
    name: profile.name,
    email: profile.email,
    email_verified: profile.emailVerified,
    customer_since: profile.createdAt.toISOString(),
  };
}

export const GET = withCustomer(async (_request, session) => {
  return jsonResponse(await profileBody(session.customer.id));
});

/**
 * Changes the customer's name, as the website's account page does. The customer in person
 * only: agents have no way to change a name (see updateProfile), and withCustomer refuses
 * every agent token.
 */
export const PATCH = withCustomer(async (request, session) => {
  const body = await readJson(request);
  if (!body) return badRequest('The request body must be a JSON object.');
  if (typeof body.name !== 'string') return badRequest('name must be a string.');
  // Throws ValidationError for a blank or overlong name, which withCustomer turns into a 400.
  await updateProfile(session.customer.id, { name: body.name });
  return jsonResponse(await profileBody(session.customer.id));
});
