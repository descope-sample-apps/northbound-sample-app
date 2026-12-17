/**
 * UCP names and versions, with no imports: the discovery documents read these, and a
 * published file must not pull the database or the token verifier in behind it.
 */
export const UCP_VERSION = '2026-08-25';
/** Northbound's payment handler: the customer's saved card, charged by the store. */
export const SAVED_CARD_HANDLER = 'camp.northbound.saved_card';
/** Northbound's extension field: which saved address it ships to, and the choices. */
export const SHIPPING_EXTENSION = 'camp.northbound.shipping';
/** Northbound's extension field on a checkout waiting for the customer's phone. */
export const APPROVAL_EXTENSION = 'camp.northbound.approval';
