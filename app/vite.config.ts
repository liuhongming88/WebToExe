import { defineConfig } from "vitest/config";
import vue from "@vitejs/plugin-vue";

// Tauri 开发端口固定 1420，必须与 tauri.conf.json devUrl 一致
export default defineConfig({
  plugins: [vue()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "es2021",
    outDir: "dist",
    assetsDir: "assets",
  },
  test: {
    include: ["tests/**/*.spec.ts"],
    // 默认 node 环境；需要 DOM 的用例在文件首行加 @vitest-environment jsdom
    environment: "node",
  },
});
