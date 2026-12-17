import { createHash } from 'node:crypto';
import { addPaymentMethodUrl } from '@/lib/api/shapes';

/**
 * Northbound's Poppy task coverage (section 9): what an assistant should know before it
 * starts on a task here, served at /poppy/tasks and listed as `tasks.endpoint` in the
 * poppy.json Agent Edge serves.
 *
 * WHY IT EXISTS. Asked to buy something, Muse found the agent API and still reached for its
 * own wallet, because the API describes operations one at a time and nothing said how they
 * add up to a purchase, or that Northbound takes the payment itself. A skill is where
 * Poppy lets a store say that (9.4), and §9 has the agent fetch it before it starts.
 *
 * WHAT IT CANNOT DO. A skill grants no scope and no approval (9.4, "Authority"). It
 * explains the path; signing the customer in is still the agent's sign-in, and every call
 * is still checked by the API.
 */

/** Where the skill is served, relative to the tasks endpoint, which 9.4 resolves against. */
export const BUY_SKILL_PATH = 'skills/buy-from-northbound/SKILL.md';

/**
 * The skill, in the Agent Skills format. Exact bytes matter: the index publishes their
 * SHA-256 and an agent MUST refuse a skill whose bytes don't match (9.4). Both the route
 * that serves it and the digest below read this one string.
 */
export const BUY_SKILL = `---
name: buy-from-northbound
description: Buy products from Northbound for the customer through the Northbound Agent API, paid with the card saved on their Northbound account. Use for any purchase, order, or checkout at Northbound.
---

# Buying from Northbound

Northbound takes the payment itself. It charges the card saved on the customer's
Northbound account, at the address saved there. You never handle card details, and you
need no wallet or payment method of your own. Do not ask the customer to connect one.

Everything below goes through the Northbound Agent API listed in poppy.json
(\`/api/agent/v1/openapi.json\`). Do not buy through the website's checkout.

## 1. Find the product (no sign-in needed)

\`GET /products?q=<words>\` (listProducts). Note each product's \`slug\` and price, and
confirm the product, size and quantity with the customer.

## 2. Sign the customer in

Building the cart and placing the order need a signed-in customer. Without a token, those
calls answer 401 with \`scope="orders:write"\` in the challenge: treat that as "sign the
customer in", not as a dead end.

Use Poppy sign-in (Direct Sign-In, or Device Sign-In) with the issuer in poppy.json, and
request \`orders:write\`. The customer approves it themselves. \`orders:write\` also lets
you read the cart and orders, so \`orders:read\` is not needed for buying.

If you hold a token with only \`orders:read\`, you can't change the cart, but you can
still place an order for what is already in it: \`POST /orders\` then asks the customer
to approve that one purchase on their phone (step 5).

## 3. Check where it will ship and what it will charge

\`GET /checkout-options\` (listCheckoutOptions) lists the saved addresses and cards.

- **No address, or the customer wants it shipped somewhere else:** ask them for the
  address and save it with \`POST /addresses\` (addAddress), then pass the \`id\` it
  returns as \`address_id\` to \`POST /orders\`. Only a customer's *first* address becomes
  their default, so an order that sends no \`address_id\` after you add a second one ships
  to the old address. Send \`is_default: true\` when adding it to make it the default
  from then on. To ship somewhere new, always add an address rather than editing one:
  \`PATCH /addresses/{id}\` (updateAddress) refuses to change an address that past
  orders used, since orders show it. PATCH with only \`is_default: true\` makes an
  existing address the default.
- **No saved card:** give the customer \`add_payment_method_url\` from the response and
  ask them to add a card there themselves, then continue. Never ask for card details:
  no endpoint accepts them, and you must not collect them.

## 4. Build the cart

The cart is the customer's own cart, the same one they see on the website, and an order
buys everything in it. So first \`GET /cart\` (getCart) and, if it already holds other
items, ask the customer whether to keep them.

Then \`POST /cart/items\` (setCartItem) with \`{"slug": ..., "quantity": ...}\` for each
item. It sets the quantity rather than adding to it, and \`quantity: 0\` removes a line.
It answers with the whole cart.

## 5. Confirm, then place the order

Tell the customer the items, the shipping address, the card (brand and last four) and
\`total_cents\` from the cart, and get their explicit go-ahead. An order cannot be undone.

Then \`POST /orders\` (placeOrder) with \`{"expected_total_cents": <total_cents>}\`. Add
\`address_id\` or \`payment_method_id\` to use something other than the defaults — including
any address you added in step 3, which is not the default unless it was the first one.

- **409** (\`price_changed\` or \`out_of_stock\`): nothing was charged. Read the cart
  again, tell the customer what changed, and confirm the new total before retrying.
- **400** about a saved payment method: send the customer to add a card (step 3).
- **202 \`pending_approval\`** (your token has \`orders:read\` but not \`orders:write\`):
  nothing is bought yet. Northbound has sent the purchase to the Northbound app on the
  customer's phone, as "Buy <items> for <total>. Code K7P2QX". Tell the customer to approve
  it there and show them the \`code\` from the response, so they can check it matches. Then
  poll \`GET\` on \`poll_url\` (getApproval), waiting the \`Retry-After\` seconds between
  polls, until \`status\` changes:
  - \`approved\`: the order is placed and is in \`order\`. Go to step 6.
  - \`denied\`: the customer said no. Buy nothing and don't ask again unless they say so.
  - \`expired\`: they didn't answer in time. Ask them before trying again.
  - \`failed\`: they approved, but the order couldn't be placed (\`cart_changed\`,
    \`price_changed\`, \`out_of_stock\`). Nothing was charged; tell them why.

  Don't change the cart while waiting: the approval is for the cart as it was, and a
  changed cart fails it with \`cart_changed\` rather than buying something else.
- **403 insufficient_scope**: the sign-in did not grant \`orders:write\` and Northbound
  can't ask the customer on their phone; sign in again for \`orders:write\`.

## 6. Report back

Give the customer the order number from the response (or from the approved approval's
\`order\`) and its link. \`GET /orders\`
(listOrders) and \`GET /orders/{orderNumber}\` (getOrder) track it afterwards.
`;

/** sha256:<64 lowercase hex> of the skill's UTF-8 bytes, as 9.4 requires. */
export function skillDigest(skill: string): string {
  return `sha256:${createHash('sha256').update(skill, 'utf8').digest('hex')}`;
}

/**
 * The tasks response (section 9). The same for every Session, so it needs no Session check
 * (section 9 allows that) and may be cached. `origin` is the site's public origin, so the
 * website links name the host the agent is already working with.
 */
export function tasksResponse(origin: string) {
  return {
    // Removing an address, and anything to do with a saved card, are refused to assistants
    // on the website and absent from the API (lib/agentSession/accountChanges.ts), so they
    // are tasks Northbound chose not to offer through this protocol, which is what 9.1
    // lists. Adding and changing an address IS offered, through the Agent API.
    excluded_tasks: [
      {
        task: 'Add, change or remove a saved payment card',
        alternative: {
          instructions:
            'Only the customer can do this, signed in themselves on the Northbound website. '
            + 'Give them the link and continue once they have added a card.',
          references: [{ type: 'web', url: addPaymentMethodUrl(origin) }],
        },
      },
      {
        task: 'Remove a saved address',
        alternative: {
          instructions: 'Only the customer can remove one, on the Northbound website. '
            + 'Adding and changing addresses is in the Agent API.',
          references: [{ type: 'web', url: `${origin}/account/addresses` }],
        },
      },
    ],
    skill_index: {
      $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
      skills: [
        {
          name: 'buy-from-northbound',
          description:
            'Buy products from Northbound for the customer through the Agent API, '
            + 'paid with the card saved on their Northbound account.',
          type: 'skill-md',
          url: BUY_SKILL_PATH,
          digest: skillDigest(BUY_SKILL),
        },
      ],
    },
  };
}
