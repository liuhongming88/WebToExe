import { defineConfig, devices } from "@playwright/test";

/**
 * E2E 只跑「渲染层主链」：启动 / 输入 / 面板 / 路由 / 更多菜单。
 *
 * 为什么不用 Tauri 打包产物：那需要签名链路 + 每台机器有 WebView2，
 * 在 CI 与日常回归里都不可靠。平台前端在**没有** `__TAURI_INTERNALS__` 时
 * 已整体降级（`DESKTOP=false` 分支遍布 MainLayout / TitleBar / theme），
 * 所以纯浏览器能真实跑到 UI 接线层——而接线断链正是当前最大的回归盲区
 * （3262 个单测全是纯函数/契约，没有一条覆盖「组件树能不能挂起来」）。
 *
 * 真机（Tauri 壳 + IPC + 产物落盘）另走人工冒烟，不在这里假装能覆盖。
 */
export default defineConfig({
  testDir: "./e2e",
  // 单 worker：dev server 只有 1420 一个端口（strictPort），并行会互相抢
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    // 必须用 localhost：vite 默认监听 ::1，探测 127.0.0.1 会判定「服务没起来」
    // 而重复拉起 dev server（strictPort 下直接报端口占用）。
    baseURL: "http://localhost:1420",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run dev",
    url: "http://localhost:1420",
    // 永远复用：本机常年开着 `npm run dev`（Tauri 开发也是它），
    // 而 strictPort 下再起一个必然报端口占用。没服务时 playwright 仍会自己拉起。
    reuseExistingServer: true,
    timeout: 180_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
