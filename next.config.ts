import type { NextConfig } from "next";

// @huggingface/transformers loads onnxruntime-node through createRequire(),
// which output file tracing cannot follow, so the standalone server (the
// self-hosted Node deploy) shipped without it and every descriptive search
// failed with "Cannot find module 'onnxruntime-node'". Ship it explicitly:
// linux/x64 for the Zima Board, plus the build machine's own platform so a
// local `node .next/standalone/server.js` works too.
const onnxBinaryDirs = [
  ...new Set(["linux/x64", `${process.platform}/${process.arch}`]),
];

const onnxRuntimeFiles = [
  "./node_modules/onnxruntime-node/package.json",
  "./node_modules/onnxruntime-node/dist/**/*",
  // onnxruntime-node require()s the CommonJS build; tracing only finds the ESM one.
  "./node_modules/onnxruntime-common/package.json",
  "./node_modules/onnxruntime-common/dist/cjs/**/*",
  ...onnxBinaryDirs.map(
    (dir) => `./node_modules/onnxruntime-node/bin/napi-v6/${dir}/**/*`,
  ),
];

const nextConfig: NextConfig = {
  agentRules: false,
  output: "standalone",

  serverExternalPackages: [
    "@huggingface/transformers",
    "@opennextjs/cloudflare",
    "onnxruntime-node",
    "sharp",
    "wrangler",
  ],

  outputFileTracingIncludes: {
    "/api/query": onnxRuntimeFiles,
  },

  // Never bundle the build machine's accounts / quota database into the
  // standalone output; copying that folder to the server would replace the
  // live data/site.sqlite. The server creates its own on first start.
  outputFileTracingExcludes: {
    "/**": ["./data/site.sqlite*"],
  },

  async redirects() {
    return [
      {
        source: "/sponsor",
        destination: "/support",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
