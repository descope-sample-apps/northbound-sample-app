/**
 * Which product an assistant is, from the client ID in its token.
 *
 * The token's `act.sub` is the OAuth client ID of the app acting for the customer —
 * Descope's token exchange documents it as exactly that — so it already identifies
 * the product, just not in words anyone would recognize. `agt_2xK9pQmR` tells a
 * customer nothing; "Muse" tells them whether to be surprised.
 *
 * THE MAPPING IS CONFIGURATION, NOT A GUESS. Client IDs are issued per Descope
 * project, and Poppy agents register dynamically, so there is no global registry to
 * look them up in and nothing in the ID itself to parse. AGENT_CLIENTS names the ones
 * this store knows; everything else is shown as a third-party agent with its raw ID,
 * which is honest rather than silent.
 *
 * AN AGENT THAT SIGNS IN WITH POPPY NEEDS NO ENTRY. Its client ID is the URL of its
 * client metadata document (Poppy 1.0 §4.1, CIMD), which Descope fetched and checked
 * before issuing the token. describeAgent reads `client_name` from that same document,
 * so Muse is called Muse without anyone adding it here. AGENT_CLIENTS still wins where
 * it has an entry: it is the store's own word, and covers IDs that are not URLs, such
 * as a front door's manually registered client.
 */

export type AgentProduct = {
  /** What the customer would call it, such as "Muse". */
  name: string;
  /** Who operates it, such as "muse.ai". The part worth trusting. */
  domain: string;
  /**
   * True when the name is the agent's own claim, read from its client metadata
   * document, rather than this store's configuration. The domain is still proven —
   * it is the host the document was served from — but any agent can call itself
   * "Muse", so a self-described name is shown with its domain beside it.
   */
  selfDescribed?: boolean;
};

let cache: { raw: string | undefined; map: Record<string, AgentProduct> } | undefined;

/**
 * Parsed per distinct value rather than once, so a test or a redeploy that changes the
 * setting is picked up. A value that doesn't parse costs the names and nothing else:
 * every assistant still appears, just unnamed.
 */
function knownClients(): Record<string, AgentProduct> {
  const raw = process.env.AGENT_CLIENTS;
  const cached = cache;
  if (cached && cached.raw === raw) return cached.map;

  const map: Record<string, AgentProduct> = {};
  if (raw?.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('not a JSON object');
      }
      for (const [clientId, value] of Object.entries(parsed)) {
        const { name, domain } = (value ?? {}) as Record<string, unknown>;
        if (typeof name === 'string' && name && typeof domain === 'string' && domain) {
          map[clientId] = { name, domain };
        } else {
          console.warn(JSON.stringify({
            event: 'agent_client_ignored',
            reason: 'needs a name and a domain',
            clientId,
          }));
        }
      }
    } catch (error) {
      console.warn(JSON.stringify({ event: 'config_error', error: `AGENT_CLIENTS ${String(error)}` }));
    }
  }

  cache = { raw, map };
  return map;
}

/** The product behind a client ID, or null when this store has no name for it. */
export function identifyAgent(clientId: string): AgentProduct | null {
  return knownClients()[clientId] ?? null;
}

/** How long a client metadata document's name is reused, and how long a failure is. */
const METADATA_TTL_MS = 60 * 60 * 1000;
const FAILURE_TTL_MS = 5 * 60 * 1000;
const METADATA_TIMEOUT_MS = 3000;
const METADATA_MAX_BYTES = 64 * 1024;
const NAME_MAX_LENGTH = 80;

const metadataCache = new Map<string, { product: AgentProduct | null; expires: number }>();

/**
 * A client ID that is a client metadata document URL: https, with a path, and no
 * fragment or credentials (the CIMD draft's rules for a client_id URL).
 */
function metadataUrl(clientId: string): URL | null {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.pathname === '/' || url.hash || url.username || url.password) {
    return null;
  }
  return url;
}

async function fromClientMetadata(url: URL, clientId: string): Promise<AgentProduct | null> {
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.text();
    if (body.length > METADATA_MAX_BYTES) throw new Error('document too large');
    const document = JSON.parse(body) as Record<string, unknown>;
    // A document that names some other client is not this client's document.
    if (document.client_id !== clientId) throw new Error('client_id does not match the URL');
    const name = typeof document.client_name === 'string'
      ? document.client_name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NAME_MAX_LENGTH)
      : '';
    if (!name) throw new Error('no client_name');
    return { name, domain: url.hostname, selfDescribed: true };
  } catch (error) {
    console.warn(JSON.stringify({
      event: 'agent_metadata_unavailable',
      clientId,
      reason: String(error),
    }));
    return null;
  }
}

/**
 * The product behind a client ID: AGENT_CLIENTS first, then, for a client ID that is a
 * client metadata URL, the name that document gives.
 *
 * ONLY PASS IDS THAT CAME FROM A VERIFIED TOKEN — orders.placed_by_agent, known_agents.
 * This fetches the URL it is given, so an ID read from a query string would let anyone
 * make the store fetch anything and print the result to a customer.
 */
export async function describeAgent(clientId: string): Promise<AgentProduct | null> {
  const configured = identifyAgent(clientId);
  if (configured) return configured;

  const url = metadataUrl(clientId);
  if (!url) return null;

  const cached = metadataCache.get(clientId);
  if (cached && cached.expires > Date.now()) return cached.product;

  const product = await fromClientMetadata(url, clientId);
  metadataCache.set(clientId, {
    product,
    expires: Date.now() + (product ? METADATA_TTL_MS : FAILURE_TTL_MS),
  });
  return product;
}

/** What a customer reads: the name, with the domain beside a name the agent gave itself. */
export function agentLabel(product: AgentProduct): string {
  return product.selfDescribed ? `${product.name} (${product.domain})` : product.name;
}

/**
 * The fragment that points at one assistant on /account/assistants.
 *
 * Shared so the link and the element it lands on can never drift apart. A client ID is
 * base64 and may carry `+`, `/` or `=`, none of which belong in a URL fragment raw, so it
 * is encoded; the `agent-` prefix keeps the id from starting with a digit, which older
 * CSS selectors cannot address.
 */
export function assistantAnchor(clientId: string): string {
  return `agent-${encodeURIComponent(clientId)}`;
}

/** Test seam. */
export function resetAgentProductCache(): void {
  cache = undefined;
  metadataCache.clear();
}
