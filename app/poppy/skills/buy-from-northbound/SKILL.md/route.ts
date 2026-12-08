import { BUY_SKILL } from '@/lib/poppy/tasks';

/**
 * The buying skill the tasks response lists (Poppy 9.4). Served from the same string its
 * digest is computed from, so the bytes an agent verifies are the bytes it gets.
 */
export const dynamic = 'force-static';

export function GET() {
  return new Response(BUY_SKILL, {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': 'public, max-age=300',
    },
  });
}
