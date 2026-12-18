// Standalone build: one self-contained posewright.html that opens by double-click.
// The app-builder build in vite.config.ts is untouched.
import { defineConfig } from "vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig({
  root: "html",
  base: "./",
  resolve: { tsconfigPaths: true },
  plugins: [tailwindcss(), viteReact(), viteSingleFile()],
  build: {
    outDir: "../standalone",
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000,
  },
});
