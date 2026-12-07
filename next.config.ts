import type { NextConfig } from "next";
import { ORGANIZATION_DOMAIN } from "./lib/api/resource";

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      // BOTH SPELLINGS OF THIS SITE, AND NOTHING ELSE. Next refuses a server action whose
      // Origin host differs from the host it was forwarded as. Behind the Agent Edge
      // worker, Vercel reports x-forwarded-host: www.northbound.camp for a page loaded
      // from the apex — the same quirk publicOrigin canonicalizes — so every form on the
      // site failed with "Invalid Server Actions request": guests could not add to cart,
      // and an agent concluded the store needed an account. Listing the two hosts keeps
      // the CSRF check intact for every other origin.
      allowedOrigins: [ORGANIZATION_DOMAIN, `www.${ORGANIZATION_DOMAIN}`],
    },
  },
};

export default nextConfig;
