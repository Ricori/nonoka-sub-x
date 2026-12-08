import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";


function keepEmbedPlaceholder(): Plugin {
  return {
    name: "nonoka-keep-embed-placeholder",
    closeBundle() {
      writeFileSync(resolve(import.meta.dirname, "dist/.gitkeep"), "");
    },
  };
}

// The app always passes the modern WASM (subtitles.ts); point jassub's fallback
// at the same file so the unused 2 MB build is not emitted.
function modernJassubOnly(): Plugin {
  return {
    name: "nonoka-modern-jassub-only",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]jassub[\\/]dist[\\/].*\.js(\?|$)/.test(id) || !code.includes("jassub-worker.wasm")) return;
      return { code: code.replaceAll("jassub-worker.wasm", "jassub-worker-modern.wasm"), map: null };
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [react(), modernJassubOnly(), keepEmbedPlaceholder()],
  worker: { plugins: () => [modernJassubOnly()] },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
        editor: resolve(import.meta.dirname, "editor.html"),
        export: resolve(import.meta.dirname, "export.html"),
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 9245,
    strictPort: true,
  },
});
