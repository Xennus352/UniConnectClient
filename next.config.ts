import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  // Pin Turbopack's module-resolution root to this project. Without it,
  // Turbopack walks up looking for a workspace root and gets confused by the
  // `pnpm-workspace.yaml` sitting next to `package-lock.json`, which is why dev
  // previously fell back to webpack (`server.mjs` forced `webpack: true`).
  turbopack: {
    root: path.resolve(process.cwd()),
  },
  experimental: {
    turbopackFileSystemCacheForDev: false,
    staleTimes: {
      dynamic: 30,
    },
  },
};

export default nextConfig;
