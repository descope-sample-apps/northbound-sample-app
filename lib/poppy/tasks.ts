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
description: Buy products from Northbound for the customer through the Northbound MCP server, with a UCP checkout paid with the card saved on their Northbound account. Use for any purchase, order, or checkout at Northbound.
---

# Buying from Northbound

Northbound takes the payment itself. It charges the card saved on the customer's
Northbound account, at the address saved there. You never handle card details, and you
need no wallet or payment method of your own. Do not ask the customer to connect one.

Everything below goes through the Northbound MCP server listed in poppy.json
(\`/api/ucp/mcp\`). Checkout is UCP's checkout capability (\`dev.ucp.shopping.checkout\`).
Do not buy through the website's checkout.

## 1. Find the product (no sign-in needed)

\`search_products\` with words from the product name. Note each product's \`slug\` and
price, and confirm the product, size and quantity with the customer.

## 2. Sign the customer in

The checkout tools need a signed-in customer. Without a token they answer HTTP 401 with a
\`resource_metadata\` challenge: sign the customer in with Poppy sign-in, requesting a
token whose \`resource\` is the MCP server's URL from poppy.json.

Request \`orders:write\` if you want to place orders on your own. \`orders:read\` is
enough to buy too: the customer then approves each purchase on their phone (step 5).

## 3. Create the checkout

\`create_checkout\` with \`{"line_items": [{"item": {"id": "<slug>"}, "quantity": 1}]}\`.
A checkout is its own basket: it does not use or change the customer's website cart.

Read the result:

- \`totals\` are in cents: \`subtotal\`, \`fulfillment\` (shipping), \`tax\`, \`total\`.
- \`payment.instruments\` are the customer's saved cards (brand and last digits only); the
  \`selected\` one is charged. To use another, pass its \`id\` in
  \`payment.instruments\` with \`update_checkout\`.
- \`camp.northbound.shipping\` is the address it ships to, and \`available\` lists the
  others. To ship elsewhere, pass \`{"address_id": ...}\` there. To ship somewhere new, add
  it first with \`add_shipping_address\` (needs \`orders:write\`).
- \`status\` and \`messages\` say what to do next:
  - \`ready_for_complete\`: go to step 4.
  - \`incomplete\`: fix what the error messages name (an unknown slug, something out of
    stock) with \`update_checkout\`, which replaces the whole checkout.
  - \`requires_escalation\`: the customer has no saved card or address. Give them
    \`continue_url\` to add one themselves, then \`get_checkout\` again. Never ask for
    card details: no tool accepts them, and you must not collect them.

## 4. Confirm, then complete

Tell the customer the items, the shipping address, the card (brand and last digits) and the
\`total\`, and get their explicit go-ahead. An order cannot be undone.

Then \`complete_checkout\` with the checkout \`id\` and \`meta["idempotency-key"]\` set
to a fresh UUID (reuse it only to retry the same attempt).

- \`completed\`: the order is placed; it is in \`order\`. Go to step 6.
- A \`price_changed\` error: nothing was charged. Tell the customer the new total, confirm
  it, and call \`complete_checkout\` again.

## 5. If the customer approves on their phone

With only \`orders:read\`, \`complete_checkout\` returns \`complete_in_progress\`.
Nothing is bought yet: Northbound has sent "Buy <items> for <total>. Code K7P2QX" to the
Northbound app on the customer's phone. Tell them to approve it there and show them the code
from \`camp.northbound.approval.code\` (also in the message), so they can check it matches.

Then call \`get_checkout\` every \`retry_after_seconds\` until the status changes:

- \`completed\`: approved, and the order is in \`order\`.
- \`canceled\`: nothing was bought. The message says why: \`buyer_declined\` (don't ask
  again unless they tell you to), \`approval_expired\` (ask before trying again), or the
  order could not be placed (\`out_of_stock\`, \`price_changed\`).

If \`complete_checkout\` answers HTTP 403 \`insufficient_scope\` instead, Northbound can't
ask the customer on their phone: sign in again for \`orders:write\`.

## 6. Report back

Give the customer the order number and its link, \`order.permalink_url\`.
\`list_orders\` and \`get_order\` track it afterwards.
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
    // lists. Adding an address IS offered, through the MCP server.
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
            + 'Adding one is the MCP server\'s add_shipping_address tool.',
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
            'Buy products from Northbound for the customer through the MCP server, with a UCP '
            + 'checkout paid with the card saved on their Northbound account.',
          type: 'skill-md',
          url: BUY_SKILL_PATH,
          digest: skillDigest(BUY_SKILL),
        },
      ],
    },
  };
}
