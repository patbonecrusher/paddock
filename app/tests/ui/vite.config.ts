//! Builds the two real pages for the UI tests, with one addition: the fake
//! daemon is loaded ahead of the app's own script, so the app finds a Tauri
//! to talk to. Nothing under `src/` is changed for this.
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vite";
import base from "../../vite.config.ts";
import { PORT } from "./port.ts";

export default mergeConfig(
  base,
  defineConfig({
    root: fileURLToPath(new URL("../..", import.meta.url)),
    build: { outDir: "tests/ui/dist", emptyOutDir: true },
    preview: { port: PORT, strictPort: true, host: "127.0.0.1" },
    plugins: [
      {
        name: "paddock-fake-daemon",
        transformIndexHtml: {
          order: "pre",
          handler: () => [
            {
              tag: "script",
              attrs: { type: "module", src: "/tests/ui/fake/daemon.ts" },
              injectTo: "head-prepend",
            },
          ],
        },
      },
    ],
  }),
);
