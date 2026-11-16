import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // the client imports ../shared (the working-hours schedule the server uses too)
    fs: { allow: [".."] },
    proxy: {
      "/api": "http://localhost:8787",
    },
  },
});
