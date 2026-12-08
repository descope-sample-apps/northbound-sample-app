import { afterEach, describe, expect, it, vi } from 'vitest';
import { withAgent, withPublic } from '@/lib/api/bearer';

const SECRET_TOKEN = 'eyJ.secret-access-token.sig';
const SECRET_SESSION = 'eyJ.secret-poppy-session.sig';

function agentRequest(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://northbound.camp/api/agent/v1${path}?q=parka`, {
    headers: {
      'poppy-extensions': '"ucp";v="1", "operations";v="3"',
      'ucp-agent': 'profile="https://agent.example/.well-known/ucp"',
      'user-agent': 'Muse/1.0',
      'poppy-session': SECRET_SESSION,
      ...headers,
    },
  });
}

type LogEntry = Record<string, unknown> & { event?: string; user_agent?: string };

function logged(spy: { mock: { calls: unknown[][] } }): LogEntry[] {
  return spy.mock.calls
    .map(([line]) => JSON.parse(String(line)) as LogEntry)
    .filter((entry) => entry.event === 'agent_protocol_headers');
}

afterEach(() => vi.restoreAllMocks());

/**
 * Whether Muse speaks UCP is the question that decides how Northbound should take payment.
 * A Poppy agent that does declares it on every request, in Poppy-Extensions, and names its
 * UCP profile in UCP-Agent — so the agent API records both, and nothing secret beside them.
 */
describe('agent protocol header log', () => {
  it('records what a signed-out agent declares', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const route = withPublic(async () => Response.json({ ok: true }));

    await route(agentRequest('/products'));

    expect(logged(spy)).toEqual([
      {
        event: 'agent_protocol_headers',
        method: 'GET',
        path: '/api/agent/v1/products',
        status: 200,
        poppy_extensions: '"ucp";v="1", "operations";v="3"',
        ucp_agent: 'profile="https://agent.example/.well-known/ucp"',
        user_agent: 'Muse/1.0',
        has_poppy_session: true,
        has_token: false,
      },
    ]);
  });

  it('records a refused request too, which is where an agent gives up', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const route = withAgent('write', async () => Response.json({ ok: true }));

    await route(agentRequest('/cart/items'), undefined);

    expect(logged(spy)).toMatchObject([{ path: '/api/agent/v1/cart/items', status: 401 }]);
  });

  it('never writes a token, a Session, or the query', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const route = withAgent('read', async () => Response.json({ ok: true }));

    await route(agentRequest('/cart', { authorization: `Bearer ${SECRET_TOKEN}` }), undefined);

    const line = spy.mock.calls.map(([l]) => String(l)).join('\n');
    expect(line).not.toContain(SECRET_TOKEN);
    expect(line).not.toContain(SECRET_SESSION);
    expect(line).not.toContain('parka');
    expect(logged(spy)).toMatchObject([{ has_token: true }]);
  });

  it('records absent headers as null and cuts long ones short', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const route = withPublic(async () => Response.json({ ok: true }));

    await route(new Request('https://northbound.camp/api/agent/v1/products', {
      headers: { 'user-agent': 'x'.repeat(5000) },
    }));

    const [entry] = logged(spy);
    expect(entry).toMatchObject({ poppy_extensions: null, ucp_agent: null, has_poppy_session: false });
    expect(entry.user_agent?.length).toBe(300);
  });

  it('still logs when the handler throws', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const route = withPublic(async () => { throw new Error('boom'); });

    await expect(route(agentRequest('/products'))).rejects.toThrow('boom');
    expect(logged(spy)).toMatchObject([{ status: 500 }]);
  });
});
