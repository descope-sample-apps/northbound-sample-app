import { inspectAgentToken, type AgentSession } from '@/lib/agentSession/descope';
import { ServiceError } from '@/lib/services/errors';
import { refusedBecause } from './refusal';
import { DPOP_ALGS, checkTokenBinding, presentedToken, proofRefusal } from './dpop';
import { withProtocolLog } from './protocolLog';
import { requestTarget, resourceMetadataUrl, SCOPE_READ, SCOPE_WRITE } from './resource';

export { API_BASE_PATH, apiBaseUrl, publicOrigin, requestTarget, resourceMetadataUrl, SCOPE_READ, SCOPE_WRITE } from './resource';

/**
 * The agent API's transport layer: bearer tokens in, status codes out.
 *
 * lib/services/errors.ts said this would come — "Sub-project B will map the same classes
 * to status codes on the agent API" — and this is that mapping. Nothing here knows how an
 * order is placed; it authenticates the caller, checks one scope, and turns a ServiceError
 * into the status code that means the same thing. The services stay transport-free, so the
 * storefront and this API cannot drift apart.
 *
 * BEARER ONLY, NEVER THE COOKIE. The storefront resolves agents from the DS cookie the
 * front door plants in an agent's browser (lib/auth/session-cookie.ts). An API is not a
 * browser: a cookie here would make every cross-site form post an authenticated request.
 * The token arrives in the Authorization header or the request is anonymous.
 */

/** What a route needs the customer to have approved. */
export type Need = 'read' | 'write';

export function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

/** The scheme name to answer in, spelled as the RFCs spell it. */
function scheme(presented: 'bearer' | 'dpop'): 'Bearer' | 'DPoP' {
  return presented === 'dpop' ? 'DPoP' : 'Bearer';
}

function quote(value: string): string {
  // auth-param values are quoted-string: backslash and quote have to be escaped or the
  // header stops parsing where the value was supposed to continue.
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/**
 * The WWW-Authenticate challenge, carrying `resource_metadata` so a client that arrives
 * with no idea who issues tokens here can find out from the 401 itself (RFC 9728 §5.1).
 * That is the whole point of answering 401 rather than 403 to an anonymous caller.
 */
function challenge(
  request: Request,
  status: number,
  error: string | undefined,
  description: string,
  scope?: string,
  schemes: Array<'Bearer' | 'DPoP'> = ['Bearer'],
  metadataUrl: string = resourceMetadataUrl(request),
): Response {
  const one = (scheme: 'Bearer' | 'DPoP') => [
    error ? `error=${quote(error)}` : undefined,
    error ? `error_description=${quote(description)}` : undefined,
    scope ? `scope=${quote(scope)}` : undefined,
    // RFC 9449 section 5: a DPoP challenge names the algorithms this store will verify a
    // proof with, so a client whose key is of the wrong kind learns it from the refusal
    // rather than from a second attempt that fails the same way.
    scheme === 'DPoP' ? `algs=${quote(DPOP_ALGS.join(' '))}` : undefined,
    `resource_metadata=${quote(metadataUrl)}`,
  ].filter(Boolean).join(', ');

  return Response.json(
    { error: error ?? 'unauthorized', error_description: description },
    {
      status,
      headers: {
        // Several challenges share one header, as RFC 9110 §11.6.1 allows and RFC 9449 §7.1
        // shows. Each is complete on its own, so a client that reads only the one it
        // speaks still finds the scope and the metadata.
        'www-authenticate': schemes.map((s) => `${s} ${one(s)}`).join(', '),
        'cache-control': 'no-store',
      },
    },
  );
}

/**
 * Whether these scopes cover what the route needs.
 *
 * orders:write satisfies a read: a customer who has let an assistant place orders with
 * their saved address and card has already allowed it to see what it is buying, and an
 * assistant that could buy but not read back what it bought would be a trap. The reverse
 * is not true — orders:read is published as `changes: "none"` and has to stay that way.
 */
export function allows(scopes: string[], need: Need): boolean {
  if (scopes.includes(SCOPE_WRITE)) return true;
  return need === 'read' && scopes.includes(SCOPE_READ);
}

/** Service errors carry a code; this is the only place it becomes a status. */
export function statusFor(error: ServiceError): number {
  switch (error.code) {
    case 'not_found': return 404;
    case 'forbidden': return 403;
    case 'invalid': return 400;
    // The request was right when it was made and the world moved: stock ran out, or the
    // price changed between the total the agent confirmed and the charge. 409, so a
    // client knows re-reading and retrying is the fix, not rewriting the request.
    case 'out_of_stock': return 409;
    case 'price_changed': return 409;
    case 'cart_changed': return 409;
    case 'busy': return 503;
    case 'approval_unavailable': return 503;
    case 'too_many_approvals': return 429;
    default: return 400;
  }
}

function serviceErrorResponse(error: ServiceError): Response {
  return Response.json(
    { error: error.code, error_description: error.message },
    { status: statusFor(error), headers: { 'cache-control': 'no-store' } },
  );
}

/**
 * A route with no token at all, for the parts of the store that are public to people and
 * so are public to their assistants too. It still maps service errors to status codes, so
 * an unknown product is a 404 here exactly as it is behind a token.
 */
export function withPublic(handler: (request: Request) => Promise<Response>) {
  return (request: Request): Promise<Response> => withProtocolLog(request, async () => {
    try {
      return await handler(request);
    } catch (error) {
      if (error instanceof ServiceError) return serviceErrorResponse(error);
      throw error;
    }
  });
}

type AgentHandler<C> = (
  request: Request,
  session: AgentSession,
  context: C,
) => Promise<Response>;

type AgentOptions<C> = {
  /**
   * Runs instead of the 403 when the token is genuine but lacks the scope this route needs.
   * Return a response to answer with it, or null for the usual insufficient_scope refusal.
   *
   * POST /orders uses it to ask the customer to approve one purchase on their phone rather
   * than turning away an assistant that only has orders:read.
   */
  onInsufficientScope?: (request: Request, session: AgentSession, context: C) => Promise<Response | null>;
};

/**
 * Wraps a route handler so it only ever runs for an agent the customer approved.
 *
 * Three refusals, each saying a different thing: no token at all (401, here is where to
 * get one), a token this store will not accept (401 invalid_token), and a real token that
 * was never approved for this (403 insufficient_scope, naming the scope to ask for).
 */
/**
 * Who is calling, or the refusal to send instead: the token checks withAgent runs, for a
 * caller that has to read the request before it knows what it needs (the MCP server, which
 * learns which tool is being called only from the JSON-RPC body).
 *
 * `audience` and `metadataUrl` are for a resource other than the site: the MCP server
 * accepts only tokens for its own URL, and its challenges point to its own metadata.
 */
export async function authenticateAgent(
  request: Request,
  need: Need,
  options: { audience?: string; metadataUrl?: string } = {},
): Promise<
  | { session: AgentSession; scheme: 'Bearer' | 'DPoP'; response?: undefined }
  | { session?: undefined; response: Response }
> {
  const metadataUrl = options.metadataUrl ?? resourceMetadataUrl(request);
  // Bearer OR DPoP. Which one an agent must use is the authorization server's call and
  // not this store's: Descope advertises DPoP, so a Poppy agent binds its token to a key
  // it holds and RFC 9449 section 7.1 then requires the DPoP scheme. Reading only Bearer
  // here is what made a correctly signed-in agent look like one that sent no token at
  // all — and told it so, which is not a refusal anyone can act on.
  const presented = presentedToken(request);
  const scope = need === 'write' ? SCOPE_WRITE : SCOPE_READ;
  if (!presented) {
    // Poppy 1.0 §7. Naming the scope is what makes this a sign-in prompt rather than a
    // dead end: the agent handles it as insufficient_scope and signs the customer in for
    // exactly this. Both schemes are offered because this API accepts both, and Bearer
    // goes first for clients that read only the first challenge.
    return {
      response: challenge(
        request,
        401,
        undefined,
        `This endpoint needs an access token the customer approved for their assistant, with ${scope}.`,
        scope,
        ['Bearer', 'DPoP'],
        metadataUrl,
      ),
    };
  }

  const { session, reason } = await inspectAgentToken(
    presented.token,
    options.audience ? { audience: options.audience } : {},
  );
  if (!session) {
    // The reason is always on the log; whether the agent hears it is refusedBecause's
    // decision, and it says no unless this deployment asked otherwise.
    return {
      response: challenge(request, 401, 'invalid_token', refusedBecause(reason), undefined, [scheme(presented.scheme)], metadataUrl),
    };
  }

  // The token is genuine. Whether THIS caller is the one it was issued to is a separate
  // question, and only a token bound to a key can answer it.
  const bound = await checkTokenBinding({
    request,
    presented,
    jkt: session.jkt,
    url: requestTarget(request),
  });
  if (!bound.ok) {
    return {
      response: challenge(request, 401, 'invalid_dpop_proof', proofRefusal(bound.reason), undefined, ['DPoP'], metadataUrl),
    };
  }

  return { session, scheme: scheme(presented.scheme) };
}

/** The 403 for a genuine token without the scope this needs, naming the scope to ask for. */
export function insufficientScope(
  request: Request,
  need: Need,
  presentedScheme: 'Bearer' | 'DPoP',
  metadataUrl?: string,
): Response {
  const scope = need === 'write' ? SCOPE_WRITE : SCOPE_READ;
  return challenge(
    request,
    403,
    'insufficient_scope',
    `The customer has not approved ${scope} for this assistant.`,
    scope,
    [presentedScheme],
    metadataUrl ?? resourceMetadataUrl(request),
  );
}

/**
 * Wraps a route handler so it only ever runs for an agent the customer approved.
 *
 * Three refusals, each saying a different thing: no token at all (401, here is where to
 * get one), a token this store will not accept (401 invalid_token), and a real token that
 * was never approved for this (403 insufficient_scope, naming the scope to ask for).
 */
export function withAgent<C = unknown>(need: Need, handler: AgentHandler<C>, options: AgentOptions<C> = {}) {
  return (request: Request, context: C): Promise<Response> => withProtocolLog(request, async () => {
    const auth = await authenticateAgent(request, need);
    if (auth.response) return auth.response;
    const { session } = auth;

    if (!allows(session.scopes, need)) {
      if (options.onInsufficientScope && allows(session.scopes, 'read')) {
        try {
          const answered = await options.onInsufficientScope(request, session, context);
          if (answered) return answered;
        } catch (error) {
          if (error instanceof ServiceError) return serviceErrorResponse(error);
          throw error;
        }
      }
      return insufficientScope(request, need, auth.scheme);
    }

    try {
      return await handler(request, session, context);
    } catch (error) {
      if (error instanceof ServiceError) return serviceErrorResponse(error);
      throw error;
    }
  });
}

/**
 * Reads a JSON body, or null when there isn't one.
 *
 * Null rather than a throw: a malformed body is the caller's mistake to be told about in
 * a 400, and routing it through an exception would put it in the same catch as a service
 * failure, where it would be answered as though the store had broken.
 */
export async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    // A body that is not JSON at all lands here, and is the same answer as one that
    // parsed into something other than an object.
  }
  return null;
}

export function badRequest(message: string): Response {
  return Response.json(
    { error: 'invalid', error_description: message },
    { status: 400, headers: { 'cache-control': 'no-store' } },
  );
}
