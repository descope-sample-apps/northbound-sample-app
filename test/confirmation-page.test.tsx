import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Customer } from '@/db/schema';

const requireCustomer = vi.fn();
const getOrder = vi.fn();
const describeAgent = vi.fn();
vi.mock('@/lib/auth/session-cookie', () => ({ requireCustomer }));
vi.mock('@/lib/services/orders', () => ({ getOrder }));
vi.mock('@/lib/agentSession/agentProducts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agentSession/agentProducts')>()),
  describeAgent,
}));

const ConfirmationPage = (await import('@/app/checkout/confirmation/[orderNumber]/page')).default;

const alice = { id: 1, email: 'alice@example.com', name: 'Alice' } as unknown as Customer;

const order = (placedByAgent: string | null) => ({
  orderNumber: 10275,
  placedByAgent,
  items: [{ id: 1, quantity: 1, nameSnapshot: 'Aurora 2P Tent', lineTotalCents: 65_000 }],
  subtotalCents: 65_000,
  shippingCents: 0,
  taxCents: 5_200,
  totalCents: 70_200,
  address: { recipient: 'Alice', line1: '1 Main St', line2: null, city: 'Boulder', region: 'CO', postalCode: '80302' },
  paymentMethod: { brand: 'visa', last4: '4242' },
});

async function render(placedByAgent: string | null) {
  requireCustomer.mockResolvedValue(alice);
  getOrder.mockResolvedValue(order(placedByAgent));
  const element = await ConfirmationPage({ params: Promise.resolve({ orderNumber: '10275' }) });
  return renderToStaticMarkup(element);
}

const visibleText = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

beforeEach(() => { requireCustomer.mockReset(); getOrder.mockReset(); describeAgent.mockReset(); });

describe('the checkout confirmation page', () => {
  it('says which assistant placed the order, linking to it', async () => {
    describeAgent.mockResolvedValue({ name: 'Instinct', domain: 'meta.ai' });
    const html = await render('cli_instinct');

    expect(visibleText(html)).toContain('Placed for you by Instinct , your AI assistant.');
    expect(html).toContain('href="/account/assistants#agent-cli_instinct"');
    expect(describeAgent).toHaveBeenCalledWith('cli_instinct');
  });

  it('still says an assistant placed it when the assistant has no name', async () => {
    describeAgent.mockResolvedValue(null);
    const html = await render('cli_opaque_9f2');

    expect(visibleText(html)).toContain('Placed for you by your AI assistant');
    expect(visibleText(html)).not.toContain('cli_opaque_9f2');
  });

  it('says nothing about an assistant when the customer placed it', async () => {
    const html = await render(null);

    expect(visibleText(html)).not.toContain('assistant');
    expect(describeAgent).not.toHaveBeenCalled();
  });
});
