<script setup lang="ts">
import { onMounted } from "vue";
import { RouterView } from "vue-router";
import { listen } from "@tauri-apps/api/event";
import { useAgentStore } from "./stores/agent";
import { useBuildStore } from "./stores/build";
import { useLogStore } from "./stores/log";
import { useThemeStore } from "./stores/theme";
import { useToolchainStore } from "./stores/toolchain";

const agent = useAgentStore();
const build = useBuildStore();
const log = useLogStore();
const theme = useThemeStore();
const toolchain = useToolchainStore();

// setup 阶段即应用主题，避免首帧闪白；具体模式来自 localStorage
theme.init();

onMounted(async () => {
  // 事件监听全局注册一次（各 store 内部有幂等守卫）
  try {
    await Promise.all([build.bind(), toolchain.bind(), agent.bind()]);
  } catch (e) {
    console.error("[WebToExe] 事件监听注册失败", e);
  }
  try {
    await toolchain.refresh();
  } catch (e) {
    console.error("[WebToExe] 工具链状态刷新失败", e);
  }
  // 托盘提示：关闭窗口被拦截最小化到托盘时弹一条系统级 Toast 提示
  try {
    await listen<string>("tray-toast", (e) => {
      log.push("SYS", e.payload, "info");
    });
  } catch {
    // tray-toast 事件不存在时静默忽略（说明 lib.rs 没 emit）
  }
});
</script>

<template>
  <RouterView />
</template>

<style>
:root {
  color-scheme: dark;
  /* 深色主题：与右侧 DeepSeek 网页底色（#1b1c1d）统一 */
  --bg-base: #1b1c1d;
  --bg-panel: #212327;
  --bg-header: #212327;
  --bg-elevated: #2a2c30;
  --text-main: #e8e8e6;
  --text-muted: #9b9b9b;
  --border-color: #35373c;
  --accent: #4d6bfe;
  --accent-hover: #3b5bdb;
  --success: #4caf50;
  --error: #f44336;
}
/* 浅色主题：由 Header 的主题按钮切换并持久化（data-theme="light"） */
:root[data-theme="light"] {
  color-scheme: light;
  --bg-base: #f5f6f8;
  --bg-panel: #ffffff;
  --bg-header: #ffffff;
  --bg-elevated: #eceef2;
  --text-main: #1d1e20;
  --text-muted: #6b7078;
  --border-color: #d6d9de;
  --accent: #4d6bfe;
  --accent-hover: #3b5bdb;
  --success: #2e7d32;
  --error: #c62828;
}
html, body, #app { height: 100%; }
body {
  margin: 0;
  padding: 0;
  background: var(--bg-base);
  color: var(--text-main);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Microsoft YaHei", sans-serif;
  font-size: 13px;
  overflow: hidden;
}
* { box-sizing: border-box; }
/* 全局防挤压：按钮 / 下拉 / 链接 / 状态徽标在窄栏中永不逐字竖排，也不被 flex 压缩 */
button, select, a, .chip, .badge, .status, .tag, .tab { white-space: nowrap; }
button, select, .chip, .badge, .status, .tag, .tab { flex-shrink: 0; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb { background: var(--border-color); border-radius: 5px; }
::-webkit-scrollbar-track { background: transparent; }
</style>
