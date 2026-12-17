import { withAgent } from '@/lib/api/bearer';
import { approvalResponse } from '@/lib/api/approvalShape';
import { checkApproval } from '@/lib/agentSession/orderApprovals';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ approvalId: string }> };

/**
 * A purchase waiting on the customer's phone: pending_approval, approved with the order it
 * placed, denied, expired, or failed.
 *
 * Polling this is what moves it along. When Descope's interval has passed, the store asks
 * Descope once whether the customer answered, and on a yes places the order it froze when the
 * approval was requested (lib/agentSession/orderApprovals.ts). Polling faster than Retry-After
 * says just returns the same answer.
 *
 * orders:read is enough, because it is what the assistant that asked holds. Only that
 * assistant, for that customer, sees the approval; anyone else gets 404.
 */
export const GET = withAgent<Context>('read', async (request, session, { params }) => {
  const { approvalId } = await params;
  const approval = await checkApproval(approvalId, { customerId: session.customer.id, agent: session.agent });
  return approvalResponse(approval, request, 200);
});
