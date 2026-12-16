import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { addresses, orders, type Address } from '@/db/schema';
import { NotFoundError, ValidationError } from './errors';
import { withWriteLock } from './writeLock';

const AddressSchema = z.object({
  id: z.number().int().positive().optional(),
  label: z.string().trim().min(1, 'Label is required').max(40),
  recipient: z.string().trim().min(1, 'Recipient is required').max(120),
  line1: z.string().trim().min(1, 'Street address is required').max(200),
  line2: z.string().trim().max(200).nullish(),
  city: z.string().trim().min(1, 'City is required').max(100),
  region: z.string().trim().min(1, 'State or region is required').max(100),
  postalCode: z.string().trim().min(1, 'Postal code is required').max(20),
  country: z.string().trim().length(2).default('US'),
  phone: z.string().trim().max(40).nullish(),
  isDefault: z.boolean().default(false),
});

export type AddressInput = z.input<typeof AddressSchema>;

export async function listAddresses(customerId: number): Promise<Address[]> {
  return db
    .select()
    .from(addresses)
    .where(eq(addresses.customerId, customerId))
    .orderBy(desc(addresses.isDefault), desc(addresses.createdAt));
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function clearDefaults(tx: Tx, customerId: number): Promise<void> {
  await tx.update(addresses)
    .set({ isDefault: false })
    .where(eq(addresses.customerId, customerId));
}

/**
 * A validation message that says which field failed. The `min(1, …)` messages above
 * already name their field ("Label is required"), but Zod's built-in ones do not: a
 * too-long label and a too-long city both read "Too big: expected string to have <=N
 * characters", and a wrong type reads "Invalid input: expected string, received number". That message
 * is what the API hands back as `error_description`, so without the field an agent cannot
 * tell which of ten fields to fix. The path is spelled the way the API spells it
 * (`postalCode` is `postal_code` on the wire, per lib/api/addressBody.ts).
 */
function describeIssue(issue: { path: PropertyKey[]; message: string }): string {
  const field = issue.path.map(String).join('.').replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  if (!field || issue.message.endsWith('is required')) return issue.message;
  return `${field}: ${issue.message}`;
}

/** What an order shows of its address. Changing any of these on a used row changes the order. */
const SHOWN_ON_ORDERS = [
  'label', 'recipient', 'line1', 'line2', 'city', 'region', 'postalCode', 'country', 'phone',
] as const;

export const ADDRESS_IN_USE =
  'This address is used by past orders and cannot be changed. '
  + 'Add a new one and make it your default instead.';

/**
 * Saves an address: a new one without `id`, a change to an existing one with it.
 *
 * `defaultIfFirst` makes a new address the default when the customer has none saved yet.
 * It is decided inside the same locked transaction as the insert, so two first addresses
 * sent at once cannot both end up default.
 *
 * AN ADDRESS ORDERS USE CANNOT BE CHANGED. orders.shipping_address_id points at the row
 * and order pages read it live, so editing it would rewrite where every past order went,
 * including placed orders not yet shipped. Only making it the default is allowed, which
 * orders do not show. deleteAddress refuses the same rows for the same reason.
 */
export async function upsertAddress(
  customerId: number,
  raw: AddressInput,
  options: { defaultIfFirst?: boolean } = {},
): Promise<Address> {
  const parsed = AddressSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError(describeIssue(parsed.error.issues[0]));

  const { id, ...values } = parsed.data;
  const normalized = {
    ...values,
    line2: values.line2 ?? null,
    phone: values.phone ?? null,
  };

  return withWriteLock(() => db.transaction(async (tx) => {
    if (id !== undefined) {
      // Scoped by customerId: editing someone else's address is NOT FOUND, not
      // FORBIDDEN, because "forbidden" would confirm the row exists. Clearing
      // defaults happens only after the row is known to belong to this customer,
      // so a failed attempt cannot strip their existing default.
      const [exists] = await tx.select().from(addresses)
        .where(and(eq(addresses.id, id), eq(addresses.customerId, customerId)))
        .limit(1);
      if (!exists) throw new NotFoundError('Address');

      if (SHOWN_ON_ORDERS.some((field) => normalized[field] !== exists[field])) {
        const [used] = await tx.select({ id: orders.id }).from(orders)
          .where(eq(orders.shippingAddressId, id))
          .limit(1);
        if (used) throw new ValidationError(ADDRESS_IN_USE);
      }

      if (normalized.isDefault) await clearDefaults(tx, customerId);

      const [updated] = await tx.update(addresses)
        .set(normalized)
        .where(and(eq(addresses.id, id), eq(addresses.customerId, customerId)))
        .returning();

      return updated;
    }

    if (options.defaultIfFirst && !normalized.isDefault) {
      const [any] = await tx.select({ id: addresses.id }).from(addresses)
        .where(eq(addresses.customerId, customerId))
        .limit(1);
      if (!any) normalized.isDefault = true;
    }

    if (normalized.isDefault) await clearDefaults(tx, customerId);

    const [created] = await tx.insert(addresses)
      .values({ ...normalized, customerId, createdAt: new Date() })
      .returning();

    return created;
  }));
}

export async function deleteAddress(customerId: number, id: number): Promise<void> {
  const [exists] = await db.select().from(addresses)
    .where(and(eq(addresses.id, id), eq(addresses.customerId, customerId)))
    .limit(1);
  if (!exists) throw new NotFoundError('Address');

  // orders.shipping_address_id is a real foreign key, so deleting an address a
  // past order points at raises SQLITE_CONSTRAINT_FOREIGNKEY — a driver error,
  // not a ServiceError, which would reach the customer as a crash. Every seeded
  // order uses its customer's default address, so this is reachable on the
  // first click for anyone with one saved address.
  const [used] = await db.select({ id: orders.id }).from(orders)
    .where(eq(orders.shippingAddressId, id))
    .limit(1);

  if (used) {
    throw new ValidationError(
      'This address is used by past orders and cannot be removed. '
      + 'Add a new one and make it your default instead.',
    );
  }

  await db.delete(addresses)
    .where(and(eq(addresses.id, id), eq(addresses.customerId, customerId)));
}

export async function setDefaultAddress(customerId: number, id: number): Promise<void> {
  const [exists] = await db.select().from(addresses)
    .where(and(eq(addresses.id, id), eq(addresses.customerId, customerId)))
    .limit(1);
  if (!exists) throw new NotFoundError('Address');

  await withWriteLock(() => db.transaction(async (tx) => {
    await clearDefaults(tx, customerId);
    await tx.update(addresses)
      .set({ isDefault: true })
      .where(and(eq(addresses.id, id), eq(addresses.customerId, customerId)));
  }));
}
