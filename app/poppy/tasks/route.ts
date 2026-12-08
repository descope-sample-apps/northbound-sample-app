import { publicOrigin } from '@/lib/api/resource';
import { tasksResponse } from '@/lib/poppy/tasks';

/**
 * Poppy task coverage (section 9): GET {tasks.endpoint}. Agents send the Session header and
 * no access token. Every Session gets the same answer, so the header is not verified, as
 * section 9 allows, and a shared cache may keep it for a few minutes.
 */
export async function GET(request: Request) {
  return Response.json(tasksResponse(publicOrigin(request)), {
    headers: { 'cache-control': 'public, max-age=300' },
  });
}
