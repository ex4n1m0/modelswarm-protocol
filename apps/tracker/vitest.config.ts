import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Unit/integration suite against MemoryStore (Phase B). Node environment only
// — no jsdom, no fake timers: the clock is injectable everywhere (D3).

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL(".", import.meta.url)),
    },
  },
  // The one thing a test needs to import a .tsx (the browser client's page
  // and its panes): the app's tsconfig says jsx "preserve" for Next to
  // compile, which leaves the JSX as it is in Vite's transform. With the
  // automatic runtime a test can render a component with React's own server
  // renderer, in Node — no browser, no extra library (tests/browser-chats
  // .test.ts, which pins what the page DRAWS: where the 2026-12-27 blocker
  // lived, a picked computer drawn as the room's pane).
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    reporters: ["default"],
  },
});
