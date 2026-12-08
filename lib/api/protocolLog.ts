/**
 * TEMPORARY: records which protocols an agent says it speaks, one line per agent API call.
 *
 * THE QUESTION IT ANSWERS. Muse sent a customer a Stripe link instead of ordering through
 * this API. Poppy's ucp extension makes UCP the payment route for an agent that supports
 * it, and such an agent declares `"ucp";v="1"` in Poppy-Extensions and names its UCP
 * profile — which lists the payment handlers it can use — in UCP-Agent. Neither header was
 * recorded anywhere, and Vercel's request log keeps no headers, so whether building UCP
 * would change what Muse does could not be checked. Remove this once it has been.
 *
 * WHAT IT NEVER WRITES. No access token and no Poppy-Session JWT, only whether each was
 * sent: the JWT carries the User ID this site knows the customer by. No query string
 * either, since a search is what the customer asked for. The headers it does write are
 * whatever the caller sent, so each is cut to a length a log line can hold.
 */
const MAX_HEADER = 300;

function header(request: Request, name: string): string | null {
  const value = request.headers.get(name);
  return value === null ? null : value.slice(0, MAX_HEADER);
}

export function logProtocolHeaders(request: Request, status: number): void {
  const presented = request.headers.get('authorization');
  console.info(JSON.stringify({
    event: 'agent_protocol_headers',
    method: request.method,
    path: new URL(request.url).pathname,
    status,
    poppy_extensions: header(request, 'poppy-extensions'),
    ucp_agent: header(request, 'ucp-agent'),
    user_agent: header(request, 'user-agent'),
    has_poppy_session: request.headers.has('poppy-session'),
    has_token: presented !== null && presented.trim() !== '',
  }));
}

/**
 * Logs every call through `run`, refused or thrown ones included: the request an agent
 * gives up after is the one worth reading. A throw is recorded as the 500 it becomes.
 */
export async function withProtocolLog(
  request: Request,
  run: () => Promise<Response>,
): Promise<Response> {
  let status = 500;
  try {
    const response = await run();
    status = response.status;
    return response;
  } finally {
    logProtocolHeaders(request, status);
  }
}
