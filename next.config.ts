import type { NextConfig } from "next";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const monacoPackage = require.resolve("monaco-editor/package.json");
const monacoRoot = dirname(monacoPackage);
const monacoDomPurify = join(
  monacoRoot,
  "esm/vs/base/browser/dompurify/dompurify.js",
);
const domPurifyEntry = require.resolve("dompurify", { paths: [monacoRoot] });
const patchedDomPurify = join(dirname(domPurifyEntry), "purify.es.mjs");

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Fleet's pages were removed; old bookmarks open the dashboard.
  async redirects() {
    return [
      { source: "/fleet/:path*", destination: "/", permanent: false },
      { source: "/servers/:path*", destination: "/", permanent: false },
    ];
  },
  experimental: { serverActions: { bodySizeLimit: "64kb" } },
  webpack(config, { isServer }) {
    if (!isServer) {
      config.resolve.alias[monacoDomPurify] = patchedDomPurify;
    }
    return config;
  },
};

export default nextConfig;
