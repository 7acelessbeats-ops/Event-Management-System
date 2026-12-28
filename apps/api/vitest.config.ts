import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
  esbuild: {
    target: "es2022",
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
  },
});
