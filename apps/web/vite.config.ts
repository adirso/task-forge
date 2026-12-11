import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, repoRoot, "");
  return {
    plugins: [react()],
    server: {
      // Set WEB_HOST to a LAN address to share TaskForge; the API stays private behind this proxy.
      host: env.WEB_HOST || "127.0.0.1",
      port: Number(env.WEB_PORT ?? 5173),
      proxy: {
        "/api": {
          target: `http://127.0.0.1:${env.API_PORT ?? 4000}`,
          changeOrigin: true,
        },
      },
    },
  };
});
