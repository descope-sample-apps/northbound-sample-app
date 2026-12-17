import { withAgent, readJson, badRequest, jsonResponse, publicOrigin } from '@/lib/api/bearer';
import { addPaymentMethodUrl, orderDetailShape, orderSummaryShape } from '@/lib/api/shapes';
import { getOrder, listOrders, placeOrder } from '@/lib/services/orders';
import { listAddresses } from '@/lib/services/addresses';
import { listPaymentMethods } from '@/lib/services/paymentMethods';
import { approvalResponse } from '@/lib/api/approvalShape';
import { approvalsEnabled, requestApproval } from '@/lib/agentSession/orderApprovals';

export const dynamic = 'force-dynamic';

/**
 * The customer's orders, newest first.
 *
 * This is the endpoint behind "where is my parka": an assistant reads the list, finds the
 * order carrying that item, and reports its status. Item names live on the detail
 * endpoint, so the list stays one row per order rather than the customer's whole history
 * of purchases in a single response.
 *
 * `mine=true` narrows the list to orders this assistant placed itself. listOrders never
 * drops the customer filter when it does, so the parameter cannot be used to read across
 * customers — it only ever narrows one customer's own orders.
 */
export const GET = withAgent('read', async (request, session) => {
  const url = new URL(request.url);
  const mine = url.searchParams.get('mine') === 'true';

  const limitParam = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitParam !== null) {
    limit = Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      return badRequest('limit must be a whole number between 1 and 50.');
    }
  }

  const orders = await listOrders(session.customer.id, {
    limit,
    ...(mine ? { placedByAgent: session.agent } : {}),
  });

  const origin = publicOrigin(request);
  return jsonResponse({
    // Echoed so that a trace, or the assistant itself, can see this response was produced
    // FOR a customer BY an agent, and that the two are not the same party.
    acting_for: session.email,
    actor: session.agent,
    orders: orders.map((order) => orderSummaryShape(order, origin)),
  });
});

/**
 * Places the customer's current cart as an order.
 *
 * THE CART IS THE ORDER. There is no items parameter: an assistant builds the cart with
 * POST /cart/items, reads back the total it is about to spend, and then commits to it.
 * Taking items here instead would mean either silently checking out whatever else the
 * customer already had in their cart, or quietly discarding it — and a purchase is not
 * somewhere to guess.
 *
 * expected_total_cents is the guardrail and SHOULD always be sent. placeOrder refuses to
 * charge anything else, so a price that moved between the cart the assistant read and the
 * charge it is making comes back as 409 rather than as a surprise on the customer's card.
 *
 * WITH orders:write, THE SCOPE IS THE APPROVAL: the order is placed and this answers 201.
 *
 * WITH ONLY orders:read, THE CUSTOMER APPROVES THIS ONE PURCHASE ON THEIR PHONE. When the
 * store has CIBA settings, it freezes the cart, has Descope push "Buy <items> for <total>.
 * Code ABC123" to the Northbound app, and answers 202 with an approval to poll
 * (GET /approvals/{id}). Without them it is 403 insufficient_scope, as it always was.
 * lib/agentSession/stepUp.ts is the storefront's version of this, which redirects a
 * browser to the Agent Edge front door; an API client can't follow that, so the store runs
 * the request itself.
 */
export const POST = withAgent('write', async (request, session) => {
  const parsed = await orderRequest(request, session.customer.id);
  if (parsed instanceof Response) return parsed;

  const order = await placeOrder(session.customer.id, {
    ...parsed,
    // Recorded on the order itself, so the customer and support can always tell which
    // assistant placed it and the customer can see it in their own order history.
    placedByAgent: session.agent,
  });

  // Read the order back rather than reshaping the row placeOrder returns. The row has no
  // items on it, and an assistant that has just spent the customer's money should be able
  // to tell them what it bought, what it cost and where it is going without asking again.
  const placed = await getOrder(session.customer.id, order.orderNumber);

  return jsonResponse(
    {
      acting_for: session.email,
      actor: session.agent,
      order: orderDetailShape(placed, publicOrigin(request)),
    },
    201,
  );
}, {
  onInsufficientScope: async (request, session) => {
    if (!approvalsEnabled()) return null;

    const parsed = await orderRequest(request, session.customer.id);
    if (parsed instanceof Response) return parsed;

    const approval = await requestApproval({ customer: session.customer, agent: session.agent, ...parsed });
    return approvalResponse(approval, request, 202);
  },
});

/**
 * The order an assistant is asking for: the address and card (the customer's defaults when
 * omitted) and the total it expects, or the 400 that says what is missing.
 *
 * Omitted ids mean the customer's defaults. That is not a shortcut this endpoint invented:
 * orders:write is published as "Place orders with your saved card, and add or change where
 * they ship" (lib/agentSession/knownAgents.ts), so the saved ones are exactly what the
 * customer approved it to use — and when the customer approves on their phone instead, the
 * order they approve ships to the same place on the same card. An assistant that means a
 * different address — one it has just added, say — names it with address_id.
 */
async function orderRequest(
  request: Request,
  customerId: number,
): Promise<Response | { addressId: number; paymentMethodId: number; expectedTotalCents?: number }> {
  const body = await readJson(request);
  if (!body) return badRequest('The request body must be a JSON object.');

  let addressId = body.address_id;
  if (addressId === undefined) {
    const addresses = await listAddresses(customerId);
    const chosen = addresses.find((a) => a.isDefault) ?? addresses[0];
    if (!chosen) {
      return badRequest('This customer has no saved address. Ask them where to ship it and add it with POST /addresses.');
    }
    addressId = chosen.id;
  }

  let paymentMethodId = body.payment_method_id;
  if (paymentMethodId === undefined) {
    const methods = await listPaymentMethods(customerId);
    const chosen = methods.find((m) => m.isDefault) ?? methods[0];
    if (!chosen) {
      // The link rides on the refusal, so the assistant can hand it straight to the
      // customer: "add a card here, then I'll place the order".
      const url = addPaymentMethodUrl(publicOrigin(request));
      return Response.json(
        {
          error: 'invalid',
          error_description: `This customer has no saved payment method. Give them ${url} to add one themselves, then try again.`,
          add_payment_method_url: url,
        },
        { status: 400, headers: { 'cache-control': 'no-store' } },
      );
    }
    paymentMethodId = chosen.id;
  }

  if (typeof addressId !== 'number' || typeof paymentMethodId !== 'number') {
    return badRequest('address_id and payment_method_id must be numbers.');
  }

  const expected = body.expected_total_cents;
  if (expected !== undefined && typeof expected !== 'number') {
    return badRequest('expected_total_cents must be a number.');
  }

  return { addressId, paymentMethodId, ...(expected === undefined ? {} : { expectedTotalCents: expected }) };
}
