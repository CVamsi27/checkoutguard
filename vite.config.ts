import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 4510,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:4511",
      "/demo": "http://127.0.0.1:4511",
    },
  },
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
  },
});
