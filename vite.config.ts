import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { injectTokenMeta } from "./src/server/api/guard";

/**
 * Dev only: the server (started with the same ATRIUM_DEV_TOKEN / ATRIUM_DEV_ORIGIN) accepts this token, so
 * inject it into the dev index.html exactly as the production server does. `npm run dev:all` wires both.
 */
function devToken(): Plugin {
  return {
    name: "atrium-dev-token",
    apply: "serve",
    transformIndexHtml: (html) => {
      const token = process.env.ATRIUM_DEV_TOKEN;
      return token ? injectTokenMeta(html, token) : html;
    },
  };
}

export default defineConfig({
  root: "src/web",
  plugins: [react(), devToken()],
  build: { outDir: "../../dist/web", emptyOutDir: true },
  server: {
    host: "localhost",
    port: 5173,
    strictPort: true,
    // changeOrigin rewrites Host to 127.0.0.1:4317 (otherwise the API's Host check answers 421).
    proxy: { "/api": { target: "http://127.0.0.1:4317", changeOrigin: true } },
  },
});
