import { createRemoteJWKSet, jwtVerify } from 'jose';

/**
 * The store as a Descope CIBA client: it asks Descope to push a purchase to the customer's
 * phone, and later asks whether they approved.
 *
 * This is the same exchange the Agent Edge front door runs for browser agents
 * (front-door/src/descope.ts, startCiba and pollToken), done here so an agent that only
 * speaks the API — OpenAPI, MCP, poppy.json — can get a purchase approved too. The store is
 * the client, with its own inbound app: CIBA_CLIENT_ID and CIBA_CLIENT_SECRET.
 *
 * NEITHER THE SECRET NOR A TOKEN IS EVER LOGGED OR RETURNED. Errors carry Descope's error
 * code and description only.
 */

const CIBA_GRANT = 'urn:openid:params:grant-type:ciba';

type Discovery = {
  issuer: string;
  token_endpoint: string;
  jwks_uri: string;
  backchannel_authentication_endpoint?: string;
};

export type CibaConfig = {
  clientId: string;
  clientSecret: string;
  discoveryUrl: string;
  scope: string;
  resource?: string;
};

/**
 * The store's CIBA settings, or null when it has none — then agents without orders:write
 * keep getting 403 insufficient_scope, exactly as before.
 *
 * The discovery document defaults to the one agents' tokens are verified against,
 * DESCOPE_DISCOVERY_URL: the CIBA inbound app lives in the same Descope project.
 */
export function cibaConfig(): CibaConfig | null {
  const clientId = process.env.CIBA_CLIENT_ID;
  const clientSecret = process.env.CIBA_CLIENT_SECRET;
  const discoveryUrl = process.env.CIBA_DISCOVERY_URL || process.env.DESCOPE_DISCOVERY_URL;
  if (!clientId || !clientSecret || !discoveryUrl) return null;
  return {
    clientId,
    clientSecret,
    discoveryUrl,
    scope: process.env.CIBA_SCOPE || 'openid',
    ...(process.env.CIBA_RESOURCE ? { resource: process.env.CIBA_RESOURCE } : {}),
  };
}

let cache: { url: string; discovery: Discovery; jwks: ReturnType<typeof createRemoteJWKSet> } | undefined;

async function discover(config: CibaConfig) {
  if (cache?.url !== config.discoveryUrl) {
    const response = await fetch(config.discoveryUrl, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`Descope discovery failed (${response.status})`);
    const discovery = (await response.json()) as Discovery;
    cache = { url: config.discoveryUrl, discovery, jwks: createRemoteJWKSet(new URL(discovery.jwks_uri)) };
  }
  return cache;
}

/** Test hook. */
export function resetCibaCache(): void {
  cache = undefined;
}

async function post(url: string, params: Record<string, string>) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params),
  });
  const text = await response.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { error: 'invalid_response' };
  }
  // Descope sometimes answers { errorCode, errorDescription } instead of OAuth's names.
  if (body.error === undefined && body.errorCode !== undefined) {
    body.error = body.errorCode;
    body.error_description = body.errorMessage ?? body.errorDescription;
  }
  return { status: response.status, body };
}

function clientAuth(config: CibaConfig) {
  return { client_id: config.clientId, client_secret: config.clientSecret };
}

export type CibaStart = { authReqId: string; expiresIn: number; interval: number };

/** Asks Descope to push this message to the customer with this email. */
export async function startCiba(
  config: CibaConfig,
  request: { email: string; bindingMessage: string },
): Promise<CibaStart> {
  const { discovery } = await discover(config);
  const endpoint = discovery.backchannel_authentication_endpoint;
  if (!endpoint) throw new Error('Descope discovery has no backchannel_authentication_endpoint; enable CIBA on the inbound app');

  const { status, body } = await post(endpoint, {
    ...clientAuth(config),
    scope: config.scope,
    ...(config.resource ? { resource: config.resource } : {}),
    login_hint: request.email,
    binding_message: request.bindingMessage,
  });
  if (status !== 200 || typeof body.auth_req_id !== 'string') {
    throw new Error(`CIBA request failed: ${String(body.error ?? status)} ${String(body.error_description ?? '')}`.trim());
  }
  return {
    authReqId: body.auth_req_id,
    expiresIn: Number(body.expires_in ?? 300),
    interval: Number(body.interval ?? 5),
  };
}

export type CibaPoll =
  | { status: 'pending'; slowDown?: boolean }
  | { status: 'approved'; claims: Record<string, unknown> }
  | { status: 'denied' | 'expired' }
  | { status: 'error'; error: string };

/**
 * Asks Descope once whether the customer has answered.
 *
 * An approval comes back as the token's verified claims, never the token itself: the store
 * has no use for it beyond knowing who approved, so it is checked and dropped here.
 */
export async function pollCiba(config: CibaConfig, authReqId: string): Promise<CibaPoll> {
  const { discovery, jwks } = await discover(config);
  const { status, body } = await post(discovery.token_endpoint, {
    ...clientAuth(config),
    grant_type: CIBA_GRANT,
    auth_req_id: authReqId,
    ...(config.resource ? { resource: config.resource } : {}),
  });

  if (status === 200 && typeof body.access_token === 'string') {
    try {
      const { payload } = await jwtVerify(body.access_token, jwks, { issuer: discovery.issuer });
      return { status: 'approved', claims: payload as Record<string, unknown> };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return { status: 'error', error: `approval token did not verify (${typeof code === 'string' ? code : 'invalid'})` };
    }
  }

  switch (body.error) {
    case 'authorization_pending':
      return { status: 'pending' };
    case 'slow_down':
      return { status: 'pending', slowDown: true };
    case 'access_denied':
      return { status: 'denied' };
    case 'expired_token':
      return { status: 'expired' };
    default:
      return { status: 'error', error: `${String(body.error ?? status)} ${String(body.error_description ?? '')}`.trim() };
  }
}
