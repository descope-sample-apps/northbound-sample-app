import { jsonResponse } from '@/lib/api/bearer';
import { listCategories } from '@/lib/services/catalog';

export const dynamic = 'force-dynamic';

/** The catalog's categories. Public, as on the website, so the app can be browsed signed out. */
export async function GET(): Promise<Response> {
  const categories = await listCategories();
  return jsonResponse({
    categories: categories.map((c) => ({ slug: c.slug, name: c.name, description: c.description })),
  });
}
