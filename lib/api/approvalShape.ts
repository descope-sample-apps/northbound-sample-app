import type { OrderApproval } from '@/db/schema';
import { formatCents } from '@/lib/money';
import { getOrder } from '@/lib/services/orders';
import { apiBaseUrl, publicOrigin } from './resource';
import { orderDetailShape } from './shapes';
import type { ApprovalLine } from '@/lib/agentSession/orderApprovals';

/**
 * An approval as the assistant sees it, on the 202 that starts it and on every poll.
 *
 * `status` is one of pending_approval, approved, denied, expired or failed. `placing` — the
 * customer said yes and the order is being placed this instant — reads as pending_approval,
 * so an assistant only ever learns of an approval with the order it produced.
 */
export type ApprovalStatus = 'pending_approval' | 'approved' | 'denied' | 'expired' | 'failed';

function publicStatus(status: OrderApproval['status']): ApprovalStatus {
  return status === 'pending' || status === 'placing' ? 'pending_approval' : status;
}

const NEXT_STEP: Record<ApprovalStatus, string> = {
  pending_approval:
    'The customer has been asked to approve this purchase in the Northbound app. Show them the code so they can check it matches, then poll poll_url, waiting Retry-After seconds between polls.',
  approved: 'The customer approved and the order is placed. Tell them what was bought and the order number.',
  denied: 'The customer declined this purchase. Nothing was bought. Do not ask again unless they tell you to.',
  expired: 'The customer did not answer in time. Nothing was bought. Ask them before placing the order again.',
  failed: 'Nothing was bought. See error_description.',
};

export async function approvalShape(approval: OrderApproval, request: Request) {
  const status = publicStatus(approval.status);
  const lines = JSON.parse(approval.items) as ApprovalLine[];
  const order = status === 'approved' && approval.orderNumber !== null
    ? orderDetailShape(await getOrder(approval.customerId, approval.orderNumber), publicOrigin(request))
    : undefined;

  return {
    approval_id: approval.id,
    status,
    // The code the customer sees on their phone. Show it to them: it is how they know the
    // request on their phone is the one you made.
    code: approval.code,
    message: approval.bindingMessage,
    items: lines.map((line) => ({ product_id: line.productId, name: line.name, quantity: line.quantity })),
    total: formatCents(approval.totalCents),
    total_cents: approval.totalCents,
    expires_at: approval.expiresAt.toISOString(),
    poll_url: `${apiBaseUrl(request)}/approvals/${approval.id}`,
    next_step: NEXT_STEP[status],
    ...(order ? { order } : {}),
    ...(status === 'failed'
      ? { error: approval.failure ?? 'order_failed', error_description: approval.failureDescription ?? 'Nothing was bought.' }
      : {}),
  };
}

/** Seconds until polling again is worth it: what's left of Descope's interval, at least 1. */
export function retryAfter(approval: OrderApproval, now = new Date()): number {
  return Math.max(1, Math.ceil((approval.nextPollAt.getTime() - now.getTime()) / 1000));
}

export async function approvalResponse(approval: OrderApproval, request: Request, status: number): Promise<Response> {
  const body = await approvalShape(approval, request);
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (body.status === 'pending_approval') headers['retry-after'] = String(retryAfter(approval));
  if (status === 202) headers.location = body.poll_url;
  return Response.json(body, { status, headers });
}
