import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  // Two pages: the main window and the Settings window.
  build: { rollupOptions: { input: ["index.html", "settings.html"] } },
});
