import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    "/api/opportunities": [
      "./data/opportunities.json",
      "./data/url_map.json",
      "./data/live_status_overlay.json",
    ],
  },
};

export default nextConfig;
