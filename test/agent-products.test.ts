import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { agentLabel, describeAgent, identifyAgent, resetAgentProductCache } from '@/lib/agentSession/agentProducts';

const MUSE = 'cli_muse_8f3Kd2';
const DOTS = 'cli_dots_7bW1nT';

function configure(value: string | undefined) {
  if (value === undefined) delete process.env.AGENT_CLIENTS;
  else process.env.AGENT_CLIENTS = value;
  resetAgentProductCache();
}

beforeEach(() => configure(JSON.stringify({
  [MUSE]: { name: 'Muse', domain: 'muse.ai' },
  [DOTS]: { name: 'Dots', domain: 'openai.com' },
})));
afterEach(() => configure(undefined));

describe('naming the product behind a client ID', () => {
  it('names a client the store knows', () => {
    expect(identifyAgent(MUSE)).toEqual({ name: 'Muse', domain: 'muse.ai' });
    expect(identifyAgent(DOTS)).toEqual({ name: 'Dots', domain: 'openai.com' });
  });

  // The honest answer for a client nobody configured. A customer is better served by
  // "third-party agent, here is its ID" than by a name the store invented.
  it('returns null for a client it has never heard of', () => {
    expect(identifyAgent('cli_someone_else')).toBeNull();
  });

  it('knows nothing when AGENT_CLIENTS is unset', () => {
    configure(undefined);
    expect(identifyAgent(MUSE)).toBeNull();
  });
});

describe('a broken setting costs the names, not the page', () => {
  it('survives a value that is not JSON', () => {
    configure('Muse = muse.ai');
    expect(identifyAgent(MUSE)).toBeNull();
  });

  it('survives a JSON array instead of an object', () => {
    configure('[{"name": "Muse"}]');
    expect(identifyAgent(MUSE)).toBeNull();
  });

  // One bad entry must not take the good ones with it.
  it('keeps the usable entries and drops the rest', () => {
    configure(JSON.stringify({
      [MUSE]: { name: 'Muse', domain: 'muse.ai' },
      [DOTS]: { name: 'Dots' },            // no domain
      cli_empty: { name: '', domain: 'x' }, // empty name
    }));
    expect(identifyAgent(MUSE)).toEqual({ name: 'Muse', domain: 'muse.ai' });
    expect(identifyAgent(DOTS)).toBeNull();
    expect(identifyAgent('cli_empty')).toBeNull();
  });
});

describe('the cache follows the setting', () => {
  it('picks up a changed value rather than serving the old one', () => {
    expect(identifyAgent(MUSE)?.name).toBe('Muse');
    configure(JSON.stringify({ [MUSE]: { name: 'Renamed', domain: 'muse.ai' } }));
    expect(identifyAgent(MUSE)?.name).toBe('Renamed');
  });
});

describe('naming an agent from its client metadata document', () => {
  const CIMD = 'https://muse.ai/oauth/client.json';
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  function serve(body: unknown, status = 200) {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
    );
  }
  afterEach(() => fetchSpy?.mockRestore());

  it('reads client_name and takes the domain from the URL', async () => {
    serve({ client_id: CIMD, client_name: 'Muse' });
    expect(await describeAgent(CIMD)).toEqual({ name: 'Muse', domain: 'muse.ai', selfDescribed: true });
  });

  it('shows the domain beside a name the agent gave itself', async () => {
    serve({ client_id: CIMD, client_name: 'Muse' });
    expect(agentLabel((await describeAgent(CIMD))!)).toBe('Muse (muse.ai)');
    expect(agentLabel({ name: 'Muse', domain: 'muse.ai' })).toBe('Muse');
  });

  it('prefers AGENT_CLIENTS and fetches nothing for a configured client', async () => {
    configure(JSON.stringify({ [CIMD]: { name: 'Muse by Muse', domain: 'muse.ai' } }));
    serve({ client_id: CIMD, client_name: 'Something else' });
    expect(await describeAgent(CIMD)).toEqual({ name: 'Muse by Muse', domain: 'muse.ai' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fetches nothing for a client ID that is not an https URL with a path', async () => {
    serve({ client_id: 'x', client_name: 'x' });
    for (const id of ['cli_someone', 'http://muse.ai/client.json', 'https://muse.ai/', 'https://u:p@muse.ai/c.json']) {
      expect(await describeAgent(id)).toBeNull();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a document that names a different client', async () => {
    serve({ client_id: 'https://evil.example/client.json', client_name: 'Muse' });
    expect(await describeAgent(CIMD)).toBeNull();
  });

  it('gives no name when the document has none, fails, or is not JSON', async () => {
    serve({ client_id: CIMD });
    expect(await describeAgent(CIMD)).toBeNull();
    resetAgentProductCache();
    serve('not found', 404);
    expect(await describeAgent(CIMD)).toBeNull();
    resetAgentProductCache();
    serve('<html>');
    expect(await describeAgent(CIMD)).toBeNull();
  });

  it('strips control characters and caps the length', async () => {
    serve({ client_id: CIMD, client_name: `Mu\nse${'x'.repeat(200)}` });
    const product = await describeAgent(CIMD);
    expect(product?.name.startsWith('Muse')).toBe(true);
    expect(product?.name.length).toBe(80);
  });

  it('fetches a document once and reuses its name', async () => {
    serve({ client_id: CIMD, client_name: 'Muse' });
    await describeAgent(CIMD);
    await describeAgent(CIMD);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
