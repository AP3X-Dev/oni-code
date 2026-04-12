import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    globals: false,
    testTimeout: 15000,
    pool: "forks",
  },
});
