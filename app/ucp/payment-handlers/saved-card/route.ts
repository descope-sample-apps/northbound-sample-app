import { SAVED_CARD_HANDLER } from '@/lib/api/ucp';

export const dynamic = 'force-static';

/**
 * What camp.northbound.saved_card means, for the UCP profile's payment_handlers entry: its
 * spec and its schema, in one JSON Schema document whose description is the spec.
 */
export function GET() {
  return Response.json(
    {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: SAVED_CARD_HANDLER,
      title: 'Northbound saved card',
      description:
        'The customer pays with a card saved on their Northbound account, and Northbound charges it itself. '
        + 'A checkout lists the saved cards in payment.instruments, with display fields only (brand, last digits, expiry). '
        + 'A platform selects one by its id ("card_<n>") and never sends or receives card details. '
        + 'Only the customer can add a card, on the Northbound website; a checkout without one is requires_escalation '
        + 'with continue_url pointing there.',
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^card_[0-9]+$' },
        handler_id: { const: SAVED_CARD_HANDLER },
        type: { const: 'card' },
        display: {
          type: 'object',
          properties: {
            brand: { type: 'string' },
            last_digits: { type: 'string' },
            expiry_month: { type: 'integer' },
            expiry_year: { type: 'integer' },
          },
        },
        selected: { type: 'boolean' },
      },
      required: ['id', 'handler_id', 'type'],
    },
    { headers: { 'cache-control': 'public, max-age=3600' } },
  );
}
