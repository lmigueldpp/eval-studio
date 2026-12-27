import path from 'node:path';
import type { NextConfig } from 'next';

const projectRoot = path.resolve(__dirname);
const nodeModulesSegment = `${path.sep}node_modules${path.sep}`;
const nestedIdx = projectRoot.lastIndexOf(nodeModulesSegment);

// If the workspace lives under an ancestor `node_modules/` directory, Next.js's
// SWC/webpack exclusion heuristic treats `src/` as third-party `node_modules`.
// Adding the relative `src` path to `transpilePackages` restricts transpilation
// to `src/` only, without bundling this repo's own `node_modules/`.
const ancestorRelativeSrc =
  nestedIdx !== -1
    ? path
        .relative(
          projectRoot.slice(0, nestedIdx + nodeModulesSegment.length),
          path.join(projectRoot, 'src'),
        )
        .split(path.sep)
        .join('/')
    : null;

const nextConfig: NextConfig = {
  serverExternalPackages: ['better-sqlite3'],
  outputFileTracingRoot: projectRoot,
  ...(ancestorRelativeSrc ? { transpilePackages: [ancestorRelativeSrc] } : {}),
  webpack: (config) => {
    config.resolve ??= {};
    config.resolve.alias = {
      ...(typeof config.resolve.alias === 'object' &&
      !Array.isArray(config.resolve.alias)
        ? config.resolve.alias
        : {}),
      '@': path.join(projectRoot, 'src'),
    };
    return config;
  },
};

export default nextConfig;
