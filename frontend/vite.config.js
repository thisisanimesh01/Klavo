import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: process.env.VITE_BASE_PATH || "/",
  plugins: [react()],
  server: {
    port: 5173,
    open: true,
  },
  build: {
    target: "esnext",
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (id.includes("@tiptap")) return "vendor-editor";
          if (id.includes("yjs") || id.includes("y-protocols") || id.includes("socket.io-client")) {
            return "vendor-collab";
          }
          if (id.includes("lucide-react")) return "vendor-icons";
          if (
            id.includes("/react/") ||
            id.includes("/react-dom/") ||
            id.includes("react-router") ||
            id.includes("@reduxjs/toolkit") ||
            id.includes("react-redux")
          ) {
            return "vendor-react";
          }
        },
      },
    },
  },
});
