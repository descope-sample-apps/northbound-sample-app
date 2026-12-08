import { describe, expect, it } from 'vitest';
import { openApiDocument } from '@/lib/api/openapi';

/**
 * Muse asked a customer to connect Shop Pay or Link to buy from Northbound, because nothing
 * it read before signing in said who takes the payment. These sentences are what tells an
 * assistant that Northbound charges the saved card, so a reword that drops them fails here.
 */
describe('the API says who takes payment', () => {
  const doc = openApiDocument('https://northbound.camp/api/agent/v1');

  it('says so in the description every assistant reads first', () => {
    expect(doc.info.description).toMatch(/charges the card saved on the customer's Northbound account/);
    expect(doc.info.description).toMatch(/needs no wallet/);
  });

  it('says so on placeOrder', () => {
    const placeOrder = doc.paths['/orders'].post;
    expect(placeOrder.operationId).toBe('placeOrder');
    expect(placeOrder.description).toMatch(/charges that saved card itself/);
    expect(placeOrder.description).toMatch(/no wallet of your own/);
  });
});
