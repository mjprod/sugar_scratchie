import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";
import tailwindcss from "@tailwindcss/vite";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { xaiImagineApi } from "./sugar-dress/server/xaiImagineApi.ts";

const meshDirectory = resolve("public/mesh");
const meshIndexFile = resolve(meshDirectory, "index.json");

function getMeshJsonFiles() {
  try {
    return readdirSync(meshDirectory)
      .filter((file) => file.toLowerCase().endsWith(".json") && file !== "index.json")
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function writeMeshIndex() {
  mkdirSync(meshDirectory, { recursive: true });
  writeFileSync(meshIndexFile, JSON.stringify({ files: getMeshJsonFiles() }, null, 2));
}

const apiProxyTarget = "http://127.0.0.1:8090";

function apiProxy() {
  return {
    // Dress calls are authorized on FastAPI, then proxied back to the Vite handlers.
    // Keep the browser Host so a public tunnel still requires DRESS_API_TOKEN.
    "/api/dress-api": {
      target: apiProxyTarget,
      changeOrigin: false,
      timeout: 3_600_000,
      proxyTimeout: 3_600_000,
    },
    "/api": {
      target: apiProxyTarget,
      changeOrigin: false,
      // Operator auth is cookie-based (login at /dashboard/login).
      // Do not inject X-Dashboard-Token here — that bypassed the login UI.
    },
  };
}

export default defineConfig(({ mode: _mode }) => {
  return {
  resolve: {
    alias: {
      "@": resolve("src/dashGame"),
    },
    dedupe: ["react", "react-dom"],
  },
  plugins: [
    // Dress /dress-api/* handlers stay on this process. /api/* proxies to FastAPI.
    xaiImagineApi(),
    react(),
    basicSsl(),
    tailwindcss(),
    {
      name: "mesh-json-index",
      buildStart() {
        writeMeshIndex();
      },
      configureServer(server) {
        server.middlewares.use("/mesh/index.json", (_request, response) => {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ files: getMeshJsonFiles() }));
        });
      },
    },
  ],
  optimizeDeps: {
    // Default scan picks up every HTML file, including the nested n8n app,
    // then skips pre-bundling when those imports do not resolve.
    entries: ["index.html"],
  },
  server: {
    host: "0.0.0.0",
    port: 5080,
    https: true,
    // The operator app is also opened through the public tunnel. Without this,
    // the HMR client uses an empty port on that host and then falls back to
    // wss://localhost:5080, which the remote browser cannot reach.
    allowedHosts: ["sugarbackend.mxjprod.work"],
    hmr: {
      protocol: "wss",
      host: "sugarbackend.mxjprod.work",
      clientPort: 443,
    },
    watch: {
      ignored: ["**/n8n/**", "**/n8n-data/**"],
    },
    proxy: apiProxy(),
  },
  preview: {
    host: "0.0.0.0",
    port: 5080,
    https: true,
    proxy: apiProxy(),
  },
  };
});
