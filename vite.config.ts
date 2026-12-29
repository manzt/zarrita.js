import tintype from "tintype/plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [tintype({ formatCommand: "vp fmt --stdin-filepath=file.ts" })],
  fmt: {
    printWidth: 88,
    sortImports: true,
    ignorePatterns: ["fixtures/**", ".changeset/**", "**/jsr.json", "**/CHANGELOG.md"],
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  test: {
    api: true,
    setupFiles: ["tintype/setup"],
    include: ["packages/**/__tests__/**/*.test.ts"],
  },
});
