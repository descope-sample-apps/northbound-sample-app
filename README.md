# Northbound

A sample outdoor gear store with a catalog, cart, checkout, order history, and email-and-password sign-in. It shows how [Agent Edge](https://github.com/descope/agent-edge) lets customers' AI agents shop for them with a Descope token, with very few changes to the store.

![The Northbound storefront](docs/storefront.png)

## Run it

```bash
pnpm install && pnpm db:setup && pnpm dev
```

Open http://localhost:3000. No configuration needed.

| Email | Password |
| --- | --- |
| `alice@example.com` | `alpine-trail-2019` |
| `bob@example.com` | `northbound-legacy-99` |
| `carol@example.com` | `summit-ridge-4410` |

## AI agents

Agent Edge runs in front of the store. It recognizes agents, sends them to the front door for the customer's approval, and blocks payment pages. The store's own sign-in doesn't change. It adds two things:

- **It accepts the agent's token.** [`lib/agentSession/descope.ts`](lib/agentSession/descope.ts) checks the Descope token in the `DS` cookie and signs the agent in as the customer with the same email. The token needs `orders:read` or `orders:write`.
- **It asks before an agent buys.** Agents connect read-only. At checkout, [`lib/agentSession/stepUp.ts`](lib/agentSession/stepUp.ts) sends an agent without `orders:write` to the front door to approve that order.
- **It won't let an agent change the account.** Northbound issues no scope for account data, so [`lib/agentSession/accountChanges.ts`](lib/agentSession/accountChanges.ts) refuses an agent that tries to edit the profile, a saved address, or a payment method. Those are the customer's own, and an agent that needs a different address can ask them. A store that wants to offer this should issue a scope for it and check that here instead.

### How much of this you need

Northbound does both halves — an API and signed-in browsing — because it is a sample. Most stores want only the first, and that on its own is a complete Poppy site.

A discovery document needs [at least one of `agent`, `apis` or `web`](https://personalagentprotocol.org/docs/0.4/spec#fields). Naming your API and nothing else is the smallest thing that works:

```json
{
  "protocol_version": "0.4",
  "organization": { "name": "Northbound", "domain": "northbound.camp" },
  "auth": {
    "scopes": {
      "orders:read": "See your orders and what you have in your cart",
      "orders:write": "Place an order with your saved address and card"
    }
  },
  "apis": [
    {
      "type": "openapi",
      "url": "https://northbound.camp/api/agent/v1/openapi.json",
      "description": "Browse the catalog, build the cart, and place and track orders"
    }
  ]
}
```

An agent reading that signs the customer in through your OAuth server, gets a token carrying the scopes you named, and spends it on the operations your OpenAPI document describes. Everywhere else it is an ordinary visitor. Section 3.1 on the `web` field: without `browser_session_endpoint`, "Personal Agents browse the site as ordinary signed-out visitors". There is nothing to build for that — no join, no cookie, no `/poppy/browser-session` route, no `poppy:browser-sign-in` scope — and your website carries on not knowing agents exist.

It isn't anonymous browsing, and you can leave that alone too. An agent that fetches a page with its own HTTP client rather than a browser sends a `Poppy-Session` header naming itself and the Session (5.2), and never an access token, so those requests are always signed out. You only have to verify the header if you act on what it claims (5.3). A store that ignores it is conformant, and a store that logs it learns which agent is reading what.

Add `web.browser_session_endpoint` when you want the browser itself signed in — the customer's real cart on the screen, a checkout that doesn't start from nothing. Listing it is a promise rather than a hint: an agent that reads it **must** join before it browses, so the field and the route ship together. That is [Browser sign-in](#browser-sign-in), below.

If you would rather agents stayed on the API, `"web": { "disabled": true }` says so. A document that sets it has to list `agent` or `apis`, and must not list `browser_session_endpoint`. It is a preference and not a control — you can't reliably tell an agent's browser from a person's — so it tells agents what you would like, rather than promising they won't come.

### The agent API

An agent needs somewhere to spend the access it was given. Northbound publishes a REST API at **`/api/agent/v1`**, described by an OpenAPI document at `/api/agent/v1/openapi.json`. `/.well-known/poppy.json` now advertises the [MCP server](#the-mcp-server-and-ucp) instead, which covers the same ground; the REST API keeps answering for clients already using it. Without that entry an agent can sign the customer in and then has no URL it is allowed to call — so "where is my parka" fails as a protocol error instead of getting an answer.

| Operation | Needs |
| --- | --- |
| `GET /products` | nothing — browsing is public here, as it is on the website |
| `GET /cart` | `orders:read` |
| `POST /cart/items` | `orders:write` |
| `GET /checkout-options` | `orders:read` — saved addresses and cards, read only |
| `GET /orders`, `GET /orders/{orderNumber}` | `orders:read` |
| `POST /orders` | `orders:write` — or `orders:read` and the customer's approval on their phone, see below |
| `GET /approvals/{approvalId}` | `orders:read` — only the assistant that asked |

Tokens go in `Authorization: Bearer`, never a cookie, and are checked by the same [`lib/agentSession/descope.ts`](lib/agentSession/descope.ts) the storefront uses. `orders:write` satisfies a read: an assistant allowed to buy with the customer's card is already allowed to see what it bought. The reverse never holds — `orders:read` is published as `changes: "none"`.

A 401 carries `WWW-Authenticate` with `resource_metadata`, pointing at `/.well-known/oauth-protected-resource/api/agent/v1` (RFC 9728), so a client that arrives knowing nothing can find the authorization server from the refusal itself. Agent Edge publishes the matching document for the site at the bare well-known path and forwards this one through to the store.

`POST /orders` buys what is in the cart; there is no `items` parameter, because taking one would mean either silently checking out whatever else the customer already had in their cart or quietly discarding it. Build the cart with `POST /cart/items`, read `total_cents` back, then send it as `expected_total_cents` — the order is refused rather than charged if the total has moved since. Every order records the assistant that placed it.

#### Approving one purchase on the customer's phone

An assistant with only `orders:read` can still buy what is in the cart, once the customer says yes. Most API and MCP clients can't run a CIBA sign-in themselves, so the store does it for them ([`lib/agentSession/orderApprovals.ts`](lib/agentSession/orderApprovals.ts)):

1. `POST /orders` freezes the cart (lines, total, address and card) and, as its own Descope client, sends a CIBA request with `login_hint` set to the customer's email and the binding message `Buy 2 × Trailhead Wool Socks, Ridgeline 3L Hardshell for $512.00. Code K7P2QX`, the shape the Northbound iPhone app parses. It answers **202** with `{status: "pending_approval", approval_id, code, poll_url, expires_at, …}`, `Retry-After` and `Location`. The assistant shows the customer the code.
2. The assistant polls `GET /approvals/{approvalId}`. **Polling is lazy:** each poll may ask Descope's token endpoint once (grant `urn:openid:params:grant-type:ciba`), only once Descope's interval has passed, and `slow_down` adds 5 seconds. The interval is claimed with one conditional `UPDATE`, so concurrent polls make one call to Descope and there is no background worker to lose on a restart. An approval nobody polls is never placed.
3. On approval the store verifies the token's signature and issuer against Descope's keys, checks it names the customer (its `email` claim; or, without one, its `sub` against the Descope user with the customer's email, which needs `DESCOPE_PROJECT_ID` and `DESCOPE_MANAGEMENT_KEY`), drops the token, and places the frozen order. If the cart changed after the request, or the total moved, nothing is bought and the approval is `failed` with `cart_changed` or `price_changed`. Otherwise the poll returns `approved` with the order.

Denied and expired requests buy nothing. A customer can have at most three approvals waiting at once. Without `CIBA_CLIENT_ID` and `CIBA_CLIENT_SECRET`, `POST /orders` answers `orders:read` with 403 `insufficient_scope` as before. An `orders:read` token can't change the cart, so this covers a cart the customer filled or that was built earlier. Browser agents still step up through the Agent Edge front door ([`stepUp.ts`](lib/agentSession/stepUp.ts)); nothing about that path changed.

The storefront did not change to get this. The endpoints call the same [`lib/services`](lib/services) functions the website's own pages call, so there is one set of rules about a customer's orders, and one cart per customer rather than a hidden second one for assistants.

Northbound also shows the customer who has been shopping for them. Every agent that signs in is recorded in `known_agents`, and **/account/assistants** lists each one with what it is allowed to do, when it was approved, when it was last active, and how many orders it placed. Checkout saves the token's `act.sub` with the order, so order history marks those orders "By your AI assistant" and the two lists name the same agent the same way.

### The MCP server and UCP

Agents such as Muse reach Northbound through an MCP server at **`/api/ucp/mcp`**, the only entry in `poppy.json`'s `apis` (`type: "mcp"`). Checkout is the [Universal Commerce Protocol](https://ucp.dev)'s checkout capability, `dev.ucp.shopping.checkout`, over UCP's MCP binding, and `/.well-known/ucp` is the UCP business profile naming the server ([`lib/agentSession/mcp/server.ts`](lib/agentSession/mcp/server.ts), [`lib/agentSession/ucp/checkouts.ts`](lib/agentSession/ucp/checkouts.ts)).

| Tool | Needs |
| --- | --- |
| `search_products`, `get_product` | nothing |
| `list_orders`, `get_order` | `orders:read` |
| `add_shipping_address` | `orders:write` |
| `create_checkout`, `get_checkout`, `update_checkout`, `cancel_checkout` | `orders:read` |
| `complete_checkout` | `orders:write` to buy at once; `orders:read` and the customer's approval on their phone |

- **Transport.** Streamable HTTP, stateless: one JSON-RPC message per POST, answered with `application/json`, no session, no SSE, no batching. `initialize`, `tools/list` and the catalog tools need no token.
- **Its own resource.** Poppy 1.0 §7 has an agent ask for a token whose `resource` is the MCP server's URL, valid there and nowhere else. The server verifies tokens with that URL as the only audience, and its 401s point to its own metadata at `/.well-known/oauth-protected-resource/api/ucp/mcp`. Set `MCP_RESOURCE` to override the URL.
- **A checkout is its own basket.** It carries line items (`item.id` is the product slug), priced in cents like the cart, and completing it buys exactly those lines; the website cart is never read or changed. That is also how an `orders:read` agent can buy.
- **Payment is the card on file.** Saved cards appear as `payment.instruments` under Northbound's handler, `camp.northbound.saved_card` (documented at `/ucp/payment-handlers/saved-card`), with display fields only. No saved card or address is `requires_escalation`, with `continue_url` pointing at the page where the customer adds one.
- **Completing.** With `orders:write` the order is placed and the checkout is `completed` with `order`. With only `orders:read`, the store runs the phone approval described above: the checkout goes to `complete_in_progress`, carrying the code in an `info` message and in `camp.northbound.approval`, and `get_checkout` moves it to `completed` once the customer approves, or `canceled` if they decline or don't answer. `complete_checkout` needs `meta["idempotency-key"]`; a retry never buys twice. A total that moved since the agent last read the checkout is refused with a `price_changed` message and nothing charged.

**In production, two things outside this repo:** the Agent Edge worker serves `poppy.json` from its `POPPY_APIS` setting, so set it to `[{"type":"mcp","url":"/api/ucp/mcp","description":"…"}]`; and the worker answers every `/.well-known/oauth-protected-resource/*` path with the site's document, so it has to forward `/.well-known/oauth-protected-resource/api/ucp/mcp` to the store. Descope also has to accept `resource=https://northbound.camp/api/ucp/mcp` and mint tokens with that audience.

### Browser sign-in

The API covers an agent that can call an API. [Poppy section 6](https://personalagentprotocol.org/docs/1.0/spec.md) covers one that drives a browser, and `/.well-known/poppy.json` now advertises it as `web.browser_session_endpoint`. Listing that field is a promise: an agent that reads it **must** join before it browses, so the entry and the route land together.

A join takes three requests from two callers who never meet.

1. The agent's browser loads **`GET /poppy/browser-session`** and gets a page with a one-time code, plus a `__Host-poppy_join` cookie that ties the code to that browser. The code lives a minute.
2. The agent itself posts the code to **`POST /poppy/browser-session/authorize`** with its `Poppy-Session` header and, to sign in, its access token. The token needs `poppy:browser-sign-in`, and a token without it gets a 403 naming the scope. **The browser never sees the token.**
3. The browser posts the form back to **`POST /poppy/browser-session`**. Only if the cookie matches the code and the agent authorized it does the store set `__Host-nb_agent_browser` and redirect.

Neither caller can finish alone, which is the whole point. An attacker who authorizes a code in their own browser and then gets a victim's browser to post it fails at step 3, because the victim's browser carries a different join cookie — the forgery [section 10.6](https://personalagentprotocol.org/docs/1.0/spec.md) exists to stop. The code is spent by the first submission whatever its result, so there is nothing to retry.

The cookie is opaque. [`lib/agentSession/browserJoin.ts`](lib/agentSession/browserJoin.ts) holds the token server-side and re-checks it on every request, so disconnecting the assistant at Descope stops the browser acting immediately rather than when the cookie expires. Signing out on the website ends the join too.

**Browsing is scoped, not a free pass.** `poppy:browser-sign-in` lets an agent browse as the customer and nothing more: checkout still sends an agent without `orders:write` to the front door, and account changes are still refused. A joined browser comes out of `getAgentSession()` as the same session a bearer token produces, so [`stepUp.ts`](lib/agentSession/stepUp.ts) and [`accountChanges.ts`](lib/agentSession/accountChanges.ts) gate it with no new policy code. That is why `poppy.json` does not set `web.unscoped`, which is for a store where the scope means the run of the account.

This is separate from Agent Edge's `DS` cookie, which is the front door's own mechanism rather than the protocol's. Both resolve to the same session; `DS` wins when a browser somehow has both. For the join to be live on a site behind Agent Edge, the worker has to advertise it too — set its `POPPY_BROWSER_SESSION_ENDPOINT` to `/poppy/browser-session`.

Set these in `.env.local`, and run Agent Edge in front of the store (see its [README](https://github.com/descope/agent-edge)):

| Variable | Value |
| --- | --- |
| `DESCOPE_DISCOVERY_URL` | Your Descope inbound app's Discovery URL |
| `DESCOPE_AUDIENCE` | The resource agents' tokens must be for. Set it to the agent API's own identifier, `https://<your site>/api/agent/v1` — that is the `resource` the protected resource metadata publishes, so it is what an agent asks Descope for. Match the front door's `RESOURCE` to it. Several, comma-separated, are accepted; see below. Unset, the audience is not checked at all. |
| `DESCOPE_ISSUER` | Optional. The authorization server named in the agent API's protected resource metadata. Unset, it is read from `DESCOPE_DISCOVERY_URL`, which is also where the token verifier gets it — so the two cannot disagree. Use the same value as Agent Edge's `DESCOPE_ISSUER`. |
| `PUBLIC_ORIGIN` | Optional. The origin to use in the discovery documents, such as `https://northbound.camp`. Unset, requests for this site are published under the domain `poppy.json` names, whichever spelling arrived, and anything else — a preview deployment, a dev server — describes itself. |
| `FRONT_DOOR_URL` | The front door, for step-up |
| `STEP_UP_SECRET` | The same value as the front door's |
| `CIBA_CLIENT_ID` / `CIBA_CLIENT_SECRET` | Optional. A Descope inbound app with CIBA enabled and push delivery, for approving API agents' purchases on the customer's phone. Unset, an agent without `orders:write` gets 403. The secret is never logged. |
| `CIBA_DISCOVERY_URL` | Optional. That app's discovery document; defaults to `DESCOPE_DISCOVERY_URL`. |
| `MCP_RESOURCE` | Optional. The resource the MCP server's tokens must be for. Defaults to its own URL, `https://<your site>/api/ucp/mcp`, as Poppy 1.0 §7 requires. |
| `CIBA_SCOPE` / `CIBA_RESOURCE` | Optional. The scope the CIBA request asks for (default `openid`) and an RFC 8707 resource to send with it. |
| `AGENT_CLIENTS` | Optional. Names the products behind agent client IDs, as JSON, so `/account/assistants` can show "Muse" instead of an opaque id. Anything unlisted appears as a third-party agent. |
| `DEMO_AUTO_SIGNUP` | `true` creates an account, with a sample address and test card, the first time a new email approves an agent. For demos. |
| `DESCOPE_INTROSPECT_CLIENT_ID` / `_SECRET` | Optional. Set both and the store checks every request against Descope, so revoking an agent takes effect immediately instead of when its token expires. Unset, it verifies the signature offline only — then keep token lifetimes short. |
| `AGENT_DEBUG_REFUSALS` | `true` puts the reason a token was refused into the 401 the agent reads, instead of only the log. **Never in production** — the reason names which claim disagreed or which email had no account, which is what someone holding a forged token wants to know. For demos, where an agent caught in a sign-in loop is otherwise unexplainable. |

### The app API

The Northbound iPhone app shows customers their cart, their orders and the assistants shopping for them, and approves agents' requests by push. It reads **`/api/app/v1`**, which is for the customer in person, not for agents:

| Operation | Returns |
| --- | --- |
| `GET /me`, `PATCH /me` | The customer's profile (name, email, whether it's verified, customer since); `{name}` changes the name, as the account page does |
| `GET /addresses`, `GET /payment-methods` | Saved addresses, and saved cards as the account pages show them (brand, last four, expiry, holder) |
| `GET /orders`, `GET /orders/{orderNumber}` | Order history and detail, with `placed_by_agent` |
| `GET /assistants` | The same list as `/account/assistants` |
| `GET /cart`, `POST /cart/items` | The customer's cart, the same one as `/cart`; `{slug, quantity}` sets a line, and `0` removes it |
| `GET /categories` | Catalog categories (public, no sign-in) |

It takes the customer's own Descope session token as `Authorization: Bearer`, verified against the project's keys ([`lib/appSession/descope.ts`](lib/appSession/descope.ts)). Only a sign-in session token is accepted: `drn` must be `DS`, and a token with scopes (an OAuth access token, which is what agents hold) or naming an OAuth client (`azp`) is refused with a 401 however valid it is. The issuer, `act` and `aud` can't make this distinction: with the OIDC-compliant JWT template sign-in tokens and inbound app tokens share an issuer, and in the Northbound project Descope puts an actor and the agent API's audience on plain sign-ins too. A refusal carries no `WWW-Authenticate` challenge, and the API isn't in `poppy.json`, the OpenAPI document or the protected resource metadata, so an agent has no way to find it. Set `DESCOPE_PROJECT_ID`, and add the user's `email` to the project's session JWT template.

### Changing which resource tokens are for

`DESCOPE_AUDIENCE` is checked here and minted by the front door's `RESOURCE`, in two separately deployed places, and a token is good for about an hour. Change one value and whichever deploys second spends that hour rejecting every agent that is already signed in. There is no ordering of a single value that avoids it.

So the setting takes a list, and the move has four steps, each safe on its own:

1. Add the new identifier beside the old one: `DESCOPE_AUDIENCE="https://northbound.camp/agent_resource,https://northbound.camp/api/agent/v1"`. Deploy. Nothing changes for anyone — a token matching **either** passes.
2. Point the front door's `RESOURCE` at the new identifier and deploy it. New tokens carry the new audience; tokens already out there carry the old one, and both are accepted.
3. Wait for the old tokens to expire.
4. Drop the old identifier from the list and deploy.

Agent Edge's `RESOURCE_URL` is a third copy of the same string. It no longer appears anywhere an agent follows — the API publishes its own metadata, and the worker leaves a `WWW-Authenticate` challenge alone when the origin already set one — but it is what the worker's own service document names, so move it too, any time after step 2.

### How customers approve

That's up to you, in the Descope approval flow. By default they sign in through Descope, with an email code or Google. If you'd rather they approve with their Northbound account, add the External Authentication action to the flow with `https://<your site>/login` as its URL, and set `DESCOPE_PROJECT_ID` and `DESCOPE_MANAGEMENT_KEY`. Northbound then tells Descope who signed in ([`lib/agentSession/externalAuth.ts`](lib/agentSession/externalAuth.ts)).

## Deploy

SQLite on Vercel doesn't keep writes, so set `DATABASE_URL` to a hosted libsql database such as Turso.

## Scripts

| Command | Does |
| --- | --- |
| `pnpm dev` | Development server |
| `pnpm build` | Production build |
| `pnpm test` | Tests |
| `pnpm db:setup` | Migrate and seed. Safe to re-run. |
| `pnpm db:generate` | Regenerate migrations after a schema change |
