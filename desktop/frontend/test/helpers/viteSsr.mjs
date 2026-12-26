import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";

const frontendRoot = fileURLToPath(new URL("../..", import.meta.url));
const testFile = basename(process.argv[1] ?? "frontend-test").replace(/\.test\.mjs$/, "");
const testCacheDir = join(frontendRoot, "node_modules", ".vite", "ssr-tests", testFile);
const ssrDependencies = ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/server", "jassub"];
const stub = (file) => fileURLToPath(new URL(file, import.meta.url));
const nodeTestAssetStubs = {
  name: "node-test-asset-stubs",
  enforce: "pre",
  resolveId(source) {
    return source.includes("?") ? stub("../stubs/asset-url.mjs") : null;
  },
};

export async function createFrontendSsrServer(t, options = {}) {
  const server = await createServer({
    root: frontendRoot,
    configFile: false,
    resolve: {
      alias: {
        jassub: stub("../stubs/jassub.mjs"),
        "@wailsio/runtime": stub("./wailsSsr.mjs"),
      },
    },
    plugins: [nodeTestAssetStubs, react()],
    ssr: { optimizeDeps: { include: ssrDependencies } },
    appType: "custom",
    logLevel: "silent",
    ...options,
    // Parallel SSR test processes must not share Vite's HMR port or optimizer cache.
    cacheDir: testCacheDir,
    server: { ...options.server, middlewareMode: true, ws: false },
  });
  t.after(() => server.close());
  return server;
}

export async function loadFrontendWailsRuntime(server) {
  return server.ssrLoadModule("/test/helpers/wailsSsr.mjs");
}

export async function loadFrontendReact(_server) {
  const [reactModule, reactDomServerModule] = await Promise.all([
    import("react"),
    import("react-dom/server"),
  ]);
  return { React: reactModule.default, ReactDOMServer: reactDomServerModule.default };
}
