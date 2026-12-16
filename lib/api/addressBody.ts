import type { Address } from '@/db/schema';
import type { AddressInput } from '@/lib/services/addresses';

/** The fields an agent may send for an address, in the API's spelling, and the service's. */
const FIELDS = {
  label: 'label',
  recipient: 'recipient',
  line1: 'line1',
  line2: 'line2',
  city: 'city',
  region: 'region',
  postal_code: 'postalCode',
  country: 'country',
  phone: 'phone',
  is_default: 'isDefault',
} as const;

type ApiField = keyof typeof FIELDS;

/**
 * Turns a request body into the service's address input, laid over `base` when one is
 * given (a PATCH changes only what it names). Anything not in FIELDS is ignored, so an
 * agent cannot set an id or a customer through the body. Validation is the service's:
 * upsertAddress refuses a missing or oversized field with a ValidationError, which the
 * API turns into a 400 naming it.
 */
export function addressFromBody(body: Record<string, unknown>, base?: Address): AddressInput {
  const input: Record<string, unknown> = base
    ? {
        label: base.label, recipient: base.recipient, line1: base.line1, line2: base.line2,
        city: base.city, region: base.region, postalCode: base.postalCode,
        country: base.country, phone: base.phone, isDefault: base.isDefault,
      }
    : {};
  for (const [apiField, field] of Object.entries(FIELDS) as [ApiField, string][]) {
    if (body[apiField] !== undefined) input[field] = body[apiField];
  }
  return input as AddressInput;
}
