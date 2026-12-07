import { describe, expect, it } from 'vitest';
// Next's own check, so this test fails the way production does rather than the way a
// hand-written matcher thinks it should.
import { isCsrfOriginAllowed } from 'next/dist/server/app-render/csrf-protection';
import nextConfig from '../next.config';

const allowed = nextConfig.experimental?.serverActions?.allowedOrigins;

/**
 * Every form on the site is a server action, and Next refuses one whose Origin host is not
 * the host it was forwarded as. Behind the Agent Edge worker, Vercel reports
 * x-forwarded-host: www.northbound.camp for a page the browser loaded from the apex, so
 * without these entries Add to Cart, sign-in and checkout all fail with "Invalid Server
 * Actions request" — which an agent reads as "this store needs an account".
 */
describe('server actions behind the edge', () => {
  it('accepts a form posted from the apex', () => {
    expect(isCsrfOriginAllowed('northbound.camp', allowed)).toBe(true);
  });

  it('accepts a form posted from www', () => {
    expect(isCsrfOriginAllowed('www.northbound.camp', allowed)).toBe(true);
  });

  it('still refuses any other site', () => {
    expect(isCsrfOriginAllowed('evil.example', allowed)).toBe(false);
    expect(isCsrfOriginAllowed('northbound.camp.evil.example', allowed)).toBe(false);
    expect(isCsrfOriginAllowed('shop.northbound.camp', allowed)).toBe(false);
  });
});
