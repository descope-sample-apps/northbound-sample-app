import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GET as tasks } from '@/app/poppy/tasks/route';
import { GET as skill } from '@/app/poppy/skills/buy-from-northbound/SKILL.md/route';

const ORIGIN = 'https://northbound.camp';

async function tasksBody() {
  const res = await tasks(new Request(`${ORIGIN}/poppy/tasks`, {
    headers: { 'poppy-session': 'eyJ.session.sig' },
  }));
  expect(res.status).toBe(200);
  return res.json();
}

/**
 * Poppy section 9: what an agent reads before it starts a task here. Muse reached for its
 * own wallet to buy a parka; the skill is where Northbound says how buying works instead.
 */
describe('task coverage', () => {
  it('lists one skill, in the 0.2.0 index format', async () => {
    const body = await tasksBody();
    expect(body.skill_index.$schema).toBe('https://schemas.agentskills.io/discovery/0.2.0/schema.json');
    expect(body.skill_index.skills).toHaveLength(1);
    const [entry] = body.skill_index.skills;
    for (const field of ['name', 'description', 'type', 'url', 'digest']) expect(entry[field]).toBeTruthy();
    expect(entry.type).toBe('skill-md');
    expect(entry.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  // 9.4: agents resolve the url against tasks.endpoint and refuse a skill whose bytes don't
  // hash to the digest. Resolve it the way an agent does and check the bytes it would get.
  it('serves the skill at the url it lists, with bytes that match the digest', async () => {
    const [entry] = (await tasksBody()).skill_index.skills;
    expect(new URL(entry.url, `${ORIGIN}/poppy/tasks`).pathname)
      .toBe('/poppy/skills/buy-from-northbound/SKILL.md');

    const res = skill();
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(res.headers.get('content-type')).toContain('text/markdown');
    expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(entry.digest);
  });

  it('names the skill in its frontmatter as the index does', async () => {
    const text = await skill().text();
    const [entry] = (await tasksBody()).skill_index.skills;
    expect(text.startsWith('---\n')).toBe(true);
    expect(text).toContain(`\nname: ${entry.name}\n`);
    expect(text).toMatch(/\ndescription: .+\n---\n/);
  });

  it('tells an agent that Northbound takes the payment and buying needs orders:write', async () => {
    const text = await skill().text();
    expect(text).toMatch(/charges the card saved on the customer's\s+Northbound account/);
    expect(text).toMatch(/need no wallet/);
    expect(text).toContain('orders:write');
    expect(text).toContain('complete_checkout');
    expect(text).toContain('/api/ucp/mcp');
  });

  it('excludes cards and removing addresses, with the website pages, but not adding addresses', async () => {
    const [cards, removal] = (await tasksBody()).excluded_tasks;
    expect(cards.task).toMatch(/payment card/);
    expect(cards.alternative.references.map((r: { url: string }) => r.url)).toEqual([`${ORIGIN}/account/payment-methods`]);
    expect(removal.task).toBe('Remove a saved address');
    expect(removal.alternative.references.map((r: { url: string }) => r.url)).toEqual([`${ORIGIN}/account/addresses`]);
  });
});
