import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';
import { sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { customers, type Customer } from '@/db/schema';
import { descopeIssuer } from '@/lib/agentSession/descope';
import { createDemoCustomer } from '@/lib/agentSession/demoSignup';

/**
 * The customer's own Descope session, as the Northbound iOS app holds it.
 *
 * THIS IS NOT THE AGENT PATH, AND MUST NEVER ACCEPT WHAT THE AGENT PATH ACCEPTS. Agents get
 * tokens from an inbound app that name them in `act`, and they
 * are confined to the scopes the customer approved on /api/agent/v1. The app API answers
 * for the customer in person: their orders, the assistants acting for them.
 *
 * The issuer can't tell the two apart: with Descope's OIDC-compliant JWT template, sign-in
 * tokens and inbound app tokens are both issued by <base>/v1/apps/<project ID>, and signed
 * with the same keys. Nor can `act` or `aud`: in the Northbound project, Descope sets act to
 * an inbound app and aud to the agent API on plain sign-ins too. What does tell them apart:
 * - drn: a sign-in session token has "DS" (a refresh token has "DSR").
 * - scope: a sign-in has none, while an OAuth access token, which is what an agent holds,
 *   always carries its scopes (the agent API needs orders:read or orders:write).
 * - azp: a sign-in never has one. This is first-party login: the customer signs in to
 *   Northbound directly, so no OAuth client is involved. azp only appears in tokens Descope
 *   issues to a third-party app, such as an agent, where it names that app's client ID.
 */
export type CustomerSession = { customer: Customer; email: string };

let keys: { url: string; jwks: ReturnType<typeof createRemoteJWKSet> } | undefined;

export function resetAppSessionCache(): void {
  keys = undefined;
}

function baseUrl(): string {
  return (process.env.DESCOPE_BASE_URL || 'https://api.descope.com').replace(/\/+$/, '');
}

function jwksFor(projectId: string) {
  const url = `${baseUrl()}/${projectId}/.well-known/jwks.json`;
  if (keys?.url !== url) keys = { url, jwks: createRemoteJWKSet(new URL(url)) };
  return keys.jwks;
}

/**
 * Which issuers a session token may name. Descope puts the project under its base URL,
 * which with a custom domain is that domain: under /v1/apps/ with the OIDC-compliant JWT
 * template, without it on older projects, and older tokens still carry the bare project ID.
 * DESCOPE_SESSION_ISSUERS overrides all three, comma-separated.
 */
async function acceptedIssuers(projectId: string): Promise<string[]> {
  const configured = process.env.DESCOPE_SESSION_ISSUERS?.split(',').map((s) => s.trim()).filter(Boolean);
  if (configured?.length) return configured;
  const issuers = [`${baseUrl()}/v1/apps/${projectId}`, `${baseUrl()}/${projectId}`, projectId];
  // On a custom domain (auth.example.com), Descope names that domain as the issuer, not
  // DESCOPE_BASE_URL. The agent API already reads the published issuer from
  // DESCOPE_DISCOVERY_URL, so accept the same one here, as long as it names this project.
  const published = await descopeIssuer();
  if (published?.endsWith(`/${projectId}`) && !issuers.includes(published)) issuers.push(published);
  return issuers;
}

/**
 * A refusal, and whether it is the one the app can explain: a genuine customer session the
 * store has no account for (or that carries no email to find one by). Everything else is
 * just invalid. noAccount is only ever true after the token has passed every agent check,
 * so it tells an agent nothing.
 */
export type CustomerTokenResult =
  | { session: CustomerSession; noAccount?: undefined }
  | { session: null; noAccount: boolean };

function reject(reason: string, noAccount = false, got?: Record<string, unknown>): CustomerTokenResult {
  console.warn(JSON.stringify({ event: 'app_token_rejected', reason, ...(got ? { got } : {}) }));
  return { session: null, noAccount };
}

/** The claims that decide acceptance, for the log. Never the token: it is a live credential. */
function peek(token: string): Record<string, unknown> | undefined {
  try {
    const claims = decodeJwt(token);
    return {
      iss: claims.iss ?? null, drn: claims.drn ?? null, azp: claims.azp ?? null,
      act: claims.act ?? null, aud: claims.aud ?? null, scope: claims.scope ?? null,
      claims: Object.keys(claims).sort(),
    };
  } catch {
    return undefined;
  }
}

/** The customer a session token belongs to, or null. Fails closed. */
export async function resolveCustomerToken(token: string): Promise<CustomerSession | null> {
  return (await inspectCustomerToken(token)).session;
}

export async function inspectCustomerToken(token: string): Promise<CustomerTokenResult> {
  const projectId = process.env.DESCOPE_PROJECT_ID;
  if (!projectId) return reject('DESCOPE_PROJECT_ID is not set');

  let payload;
  try {
    ({ payload } = await jwtVerify(token, jwksFor(projectId), { issuer: await acceptedIssuers(projectId) }));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return reject(`not verified: ${typeof code === 'string' ? code : 'invalid token'}`, false, peek(token));
  }

  if (payload.scope !== undefined) return reject('token carries scopes, so it is an OAuth access token, not a sign-in', false, peek(token));
  // First-party sign-ins never carry azp; only tokens issued to a third-party app (an agent) do.
  if (payload.azp !== undefined) return reject('token names a third-party app in azp, so it is not a first-party sign-in', false, peek(token));
  if (payload.drn !== 'DS') return reject('not a session token', false, peek(token));
  if (typeof payload.email !== 'string' || !payload.email) {
    return reject('no email claim; add it to the session JWT template', true);
  }

  const email = payload.email;
  const [existing] = await db.select().from(customers)
    .where(sql`lower(${customers.email}) = ${email.toLowerCase()}`)
    .limit(1);
  const customer = existing ?? (process.env.DEMO_AUTO_SIGNUP === 'true'
    ? await createDemoCustomer(email, typeof payload.name === 'string' ? payload.name : undefined)
    : undefined);
  if (!customer) return reject('no Northbound customer with that email', true);

  return { session: { customer, email } };
}
