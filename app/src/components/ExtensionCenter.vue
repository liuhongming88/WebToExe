<!-- 扩展中心：插件与免费大模型网关入口。
     Popover 版：从侧边栏「扩展中心」按钮向上展开的气泡卡片（父级须为 relative）。
     注：handleFreeProvider 采用「全自动网关发现」——调用 Rust auto_discover_gateway
     （配置文件读取 + 8787-8791 端口盲扫双保险），客户端不写死端口。
     探测不到时自动调 ensure_gateway_running，拉起打包在安装包里的网关 exe（冷启动拉起）。 -->
<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { usePluginStore } from "../stores/pluginStore";
import { useDevmodeStore } from "../stores/devmode";
import { useWebchatStore } from "../stores/webchat";
import { api, errMsg, type Provider } from "../api/invoke";

// v-model:visible 受控协议：由侧边栏按钮切换显隐
const props = defineProps<{ visible: boolean }>();
const emit = defineEmits<{ (e: "update:visible", v: boolean): void }>();

/** auto_discover_gateway 返回结构（GatewayInfo；token 实为 gateway.json 的 apiKey，如 sk-free） */
interface GatewayInfo {
  port: number;
  base_url: string;
  token: string;
}

/**
 * 把探测到的网关写进大模型配置（brain.json 的 providers），让模型下拉框能读到模型。
 * token 即 gateway.json 的 apiKey（如 sk-free），作为 Provider 的 apiKey；本地免 Key 留空亦可。
 */
async function applyGatewayToBrainConfig(gateway: GatewayInfo) {
  const cfg = await api.getBrainConfig();
  const id = "dsh-free";
  const existing = cfg.providers.find((p) => p.id === id);
  const provider: Provider = {
    id,
    name: "DSH 免费大模型网关",
    baseUrl: gateway.base_url,
    apiKey: gateway.token || "",
    model: existing?.model || "auto",
  };
  if (existing) {
    Object.assign(existing, provider);
  } else {
    cfg.providers.push(provider);
  }
  cfg.activeProviderId = id;
  await api.saveBrainConfig(cfg);
}

/**
 * 探测本地网关；探测不到时触发客户端「冷启动拉起」——
 * Rust `ensure_gateway_running` 会自动启动打包在安装包里的 WebToExe-Gateway-Setup.exe
 * （或已安装的 WebToExe-Gateway.exe --run），并轮询等待就绪（最长 20s）。
 * 保证「一键连接本地网关」在用户没手动开网关时也能无感完成。
 */
async function ensureGateway(): Promise<GatewayInfo> {
  try {
    return await invoke<GatewayInfo>("auto_discover_gateway");
  } catch {
    // 探测不到 → 自动拉起打包的网关进程（生命周期管理冷启动）
    return await invoke<GatewayInfo>("ensure_gateway_running");
  }
}

const isDownloading = ref(false);
const pluginStore = usePluginStore();
// 子 Webview 遮罩：原生绘制层永远盖在 HTML 之上，弹窗打开时必须隐藏网页，否则会被盖死
const webchat = useWebchatStore();
// 开发者网关配置：连接后 baseUrl/apiKey 写在这里，模型下拉据此拉取 30 款免费模型
const dev = useDevmodeStore();

// 网关模型下拉：拉取 /v1/models，默认选第一款，选中即持久化到 brain 配置（发送带此 ID）
const gatewayModels = ref<string[]>([]);
const selectedModel = ref("");
const modelLoading = ref(false);
const modelMsg = ref("");

/** 官方免费大模型 Provider 插件包 Gitee 直链（v1.1.0 release 附件，已验证 HTTP 200 + 契约合规） */
const giteeProviderUrl =
  "https://gitee.com/WebToExe/dsh-ai-swe-full/releases/download/v1.1.0/provider.zip";
const isInstalling = ref(false);
const installMsg = ref<{ ok: boolean; text: string } | null>(null);

// 展开/收起：联动子 Webview 遮罩。原生绘制层永远盖在 HTML 之上（web_chat 是原生 Tauri
// Webview，CSS z-index 对它无效），弹窗打开时必须 setOverlay 隐藏网页，否则会被盖死。
// 展开时顺带刷新插件列表 + 读回网关配置并自动拉取模型列表（重新拉取，不依赖旧内存数组）。
watch(
  () => props.visible,
  (v) => {
    if (v) {
      void webchat.setOverlay(true);
      pluginStore.fetchPlugins();
      // 读回已保存的网关配置（baseUrl/apiKey），连上过就自动拉模型列表
      void dev.loadGateway().then(() => {
        if (dev.gateway.baseUrl.trim()) void loadGatewayModels();
      });
    } else {
      void webchat.setOverlay(false);
    }
  },
);

// 组件卸载时若弹窗仍开着，恢复子 Webview，避免遮罩状态泄漏
onBeforeUnmount(() => {
  if (props.visible) void webchat.setOverlay(false);
});

/** 拉取网关模型列表（GET {baseUrl}/v1/models → 30 多款免费模型），成功默认选第一款 */
async function loadGatewayModels() {
  let base = dev.gateway.baseUrl.trim();
  let key = dev.gateway.apiKey;
  // 兜底：dev 网关未读到时从 brain 配置读 dsh-free 激活 Provider
  if (!base) {
    try {
      const cfg = await api.getBrainConfig();
      const p =
        cfg.providers.find((x) => x.id === "dsh-free") ??
        cfg.providers.find((x) => x.id === cfg.activeProviderId);
      if (p) {
        base = p.baseUrl;
        key = p.apiKey;
      }
    } catch {
      /* 读不到配置时按未连接处理 */
    }
  }
  if (!base) {
    modelMsg.value = "请先连接网关（点「探测本地网关」）再拉取模型";
    return;
  }
  modelLoading.value = true;
  modelMsg.value = "正在请求 /v1/models…";
  try {
    const r = await api.fetchGatewayModels(base, key);
    gatewayModels.value = r.models;
    modelMsg.value = r.ok ? `✅ ${r.message}` : r.message;
    if (r.models.length) {
      // 默认选中第一款；当前选择仍在列表内则保留（不打断用户已做的选择）
      const cur = selectedModel.value;
      if (!cur || !r.models.includes(cur)) {
        selectedModel.value = r.models[0];
        await persistModel(r.models[0]);
      }
    }
  } catch (e) {
    modelMsg.value = errMsg(e);
  } finally {
    modelLoading.value = false;
  }
}

/** 把选中的模型持久化到 brain 配置的 dsh-free 激活 Provider（发送时后端读取该 ID） */
async function persistModel(model: string) {
  try {
    const cfg = await api.getBrainConfig();
    const p = cfg.providers.find((x) => x.id === "dsh-free");
    if (p) {
      p.model = model;
      cfg.activeProviderId = "dsh-free";
      await api.saveBrainConfig(cfg);
    }
    // 同步开发者终端/设置页的网关模型显示
    dev.gateway.model = model;
  } catch (e) {
    // 持久化失败不阻断交互，仅提示
    modelMsg.value = `保存模型失败：${errMsg(e)}`;
  }
}

/** 模型下拉变更：更新选中项并立即持久化（发送带此模型 ID） */
function onModelChange(e: Event) {
  const m = (e.target as HTMLSelectElement).value;
  selectedModel.value = m;
  void persistModel(m);
  modelMsg.value = `已选模型：${m}`;
}

/** 一键免费获取内置大模型：从 Gitee 直链下载安装 provider-dsh-free，成功后刷新列表 */
const installFreeFromGitee = async () => {
  isInstalling.value = true;
  installMsg.value = null;
  try {
    const err = await pluginStore.installPluginFromUrl(giteeProviderUrl);
    if (err) {
      installMsg.value = { ok: false, text: `安装失败：${err}` };
    } else {
      // 安装成功：自动探测网关并写入大模型配置（brain.json providers），让下拉框能读到模型。
      // 探测不到时客户端自动拉起打包的网关（生命周期管理冷启动），全程无感。
      try {
        const gateway = await ensureGateway();
        await applyGatewayToBrainConfig(gateway);
        installMsg.value = {
          ok: true,
          text: `✓ 已安装 provider-dsh-free，并接入网关 ${gateway.base_url}（下拉框可读模型）`,
        };
        // 装完插件顺带拉取 30 款免费模型，填充模型下拉
        void loadGatewayModels();
      } catch {
        installMsg.value = {
          ok: true,
          text: "✓ 已安装 provider-dsh-free（网关启动失败，点「探测本地网关」重试）",
        };
      }
    }
    // 无论成败，重新拉取列表同步状态
    void pluginStore.fetchPlugins();
  } finally {
    isInstalling.value = false;
  }
};

function closeModal() {
  emit("update:visible", false);
}

/** 免费大模型：自动探测本地网关在哪（config + 端口盲扫），连上即接入；探测不到自动拉起 */
const handleFreeProvider = async () => {
  isDownloading.value = true;
  try {
    // 核心：自动探测网关在哪；探测不到则客户端自动启动打包的网关（冷启动拉起）
    const gateway = await ensureGateway();

    // 把自动拿到的 base_url 和 token 写入配置（devmode 网关 = agent 极速通道）
    dev.gateway.baseUrl = gateway.base_url;
    dev.gateway.apiKey = gateway.token;
    await dev.saveGateway();
    // 同时写入大模型配置（brain.json providers），让设置页/主界面模型下拉框能读到 30 款
    await applyGatewayToBrainConfig(gateway);
    // 连接后立即拉取 30 款免费模型，填充模型下拉；不关弹窗，让用户直接看到模型列表
    void loadGatewayModels();
    console.log("网关已连接:", gateway);
    modelMsg.value = `✅ 已连接网关 ${gateway.base_url}，正在拉取模型列表…`;
  } catch (error: any) {
    // 探测失败，说明用户电脑上没开网关
    console.error(error);
    alert(`未检测到网关服务，请确认网关程序已启动！`);
  } finally {
    isDownloading.value = false;
  }
};
</script>

<template>
  <!-- Popover：从按钮上方展开，宽度与按钮（.ext-anchor）完全对齐，落在左栏 HTML 带内 -->
  <div v-if="visible" class="ext-popover">
    <!-- 透明遮罩：盖住整页，点任意处关闭（位于卡片下方） -->
    <div class="ext-backdrop" @click="closeModal"></div>

    <div class="ext-card">
      <!-- 顶部渐变 Hero：AI 核心引擎 + 一键免费获取 -->
      <div class="ext-hero">
        <div class="ext-hero-badge">AI 核心引擎</div>
        <div class="ext-hero-title">免 Key 免费大模型</div>
        <div class="ext-hero-desc">一键安装官方 Provider，自动探测本地网关</div>
        <button
          class="ext-hero-btn"
          :disabled="isInstalling"
          @click="installFreeFromGitee"
        >
          <span v-if="isInstalling" class="ext-spinner" />
          <span v-else class="ext-glow">⚡</span>
          {{ isInstalling ? "正在安装…" : "一键免费获取" }}
        </button>
        <button
          class="ext-hero-btn ext-hero-btn-ghost"
          :disabled="isDownloading"
          @click="handleFreeProvider"
        >
          <span v-if="isDownloading" class="ext-spinner" />
          {{ isDownloading ? "正在探测网关…" : "探测本地网关" }}
        </button>
        <div v-if="installMsg" :class="['ext-msg', installMsg.ok ? 'ok' : 'err']">
          {{ installMsg.text }}
        </div>
      </div>

      <!-- 网关模型下拉：连接后自动拉取 30 款免费模型，默认选第一款，发送带此模型 ID -->
      <div class="ext-model">
        <div class="ext-model-head">
          <span class="ext-model-title">免费模型（{{ gatewayModels.length }}）</span>
          <button
            class="ext-model-refresh"
            :disabled="modelLoading || !dev.gateway.baseUrl"
            :title="dev.gateway.baseUrl ? '重新拉取模型列表' : '请先连接网关'"
            @click="loadGatewayModels"
          >
            {{ modelLoading ? "…" : "🔄" }}
          </button>
        </div>
        <select
          v-if="gatewayModels.length"
          class="ext-model-select"
          :value="selectedModel"
          @change="onModelChange"
        >
          <option v-for="m in gatewayModels" :key="m" :value="m">{{ m }}</option>
        </select>
        <div v-else class="ext-model-empty">
          {{ dev.gateway.baseUrl ? "点「🔄」拉取模型列表" : "先连接网关，再拉取 30 款免费模型" }}
        </div>
        <div v-if="modelMsg" :class="['ext-msg', modelMsg.startsWith('✅') ? 'ok' : 'err']">
          {{ modelMsg }}
        </div>
      </div>

      <!-- 插件列表：单列紧凑卡片 -->
      <div class="ext-list">
        <div v-for="p in pluginStore.plugins" :key="p.id" class="ext-card-item">
          <div class="ext-card-info">
            <span class="ext-card-name">{{ p.name }}</span>
            <span class="ext-card-type">{{ p.type }}</span>
          </div>
          <span class="ext-status">已装</span>
        </div>
        <div v-if="!pluginStore.plugins.length" class="ext-empty">
          暂无插件 · 点击上方「一键免费获取」安装
        </div>
      </div>
      </div>
    </div>
</template>

<style scoped>
/* ===== Popover：从按钮上方展开，宽度与按钮（.ext-anchor）完全对齐 ===== */
.ext-popover {
  position: absolute;
  left: 0;
  bottom: 100%;
  margin-bottom: 8px;
  width: 100%;
  /* 最高层级：任何弹窗必须盖在网页之上（原生 Webview 由 setOverlay 隐藏兜底） */
  z-index: 9999;
}
/* 透明遮罩：盖住整页，点任意处关闭（在卡片下方） */
.ext-backdrop {
  position: fixed;
  inset: 0;
  z-index: -10;
}
.ext-card {
  position: relative;
  background: #1e1e1e;
  border: 1px solid #374151;
  border-radius: 12px;
  max-height: 70vh;
  overflow: auto;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.55);
  color: #e5e7eb;
}
/* ===== Hero：渐变顶部 ===== */
.ext-hero {
  padding: 14px 14px 16px;
  border-radius: 11px 11px 0 0;
  background: linear-gradient(160deg, #312e81 0%, #1e1b4b 55%, #111827 100%);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ext-hero-badge {
  align-self: flex-start;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.4px;
  padding: 2px 8px;
  border-radius: 999px;
  color: #c7d2fe;
  background: rgba(99, 102, 241, 0.22);
  border: 1px solid rgba(129, 140, 248, 0.4);
}
.ext-hero-title {
  font-size: 15px;
  font-weight: 700;
  color: #f9fafb;
}
.ext-hero-desc {
  font-size: 11.5px;
  color: #9ca3af;
  margin-bottom: 4px;
}
.ext-hero-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 8px 14px;
  border: none;
  border-radius: 8px;
  background: linear-gradient(90deg, #6366f1, #8b5cf6);
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: filter 0.15s, transform 0.1s;
}
.ext-hero-btn:hover:not(:disabled) {
  filter: brightness(1.1);
  transform: translateY(-1px);
}
.ext-hero-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}
.ext-hero-btn-ghost {
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.16);
  font-weight: 500;
}
.ext-glow {
  filter: drop-shadow(0 0 6px rgba(255, 220, 120, 0.9));
  font-size: 13px;
}
.ext-msg {
  font-size: 11.5px;
}
.ext-msg.ok {
  color: #4ade80;
}
.ext-msg.err {
  color: #f87171;
}
/* ===== 网关模型下拉 ===== */
.ext-model {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px 0;
}
.ext-model-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ext-model-title {
  font-size: 12px;
  font-weight: 600;
  color: #c7d2fe;
}
.ext-model-refresh {
  flex-shrink: 0;
  padding: 2px 8px;
  border: 1px solid #374151;
  border-radius: 6px;
  background: transparent;
  color: #9ca3af;
  font-size: 12px;
  cursor: pointer;
}
.ext-model-refresh:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ext-model-select {
  width: 100%;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #262626;
  color: #f3f4f6;
  font-size: 12px;
  outline: none;
}
.ext-model-select:focus {
  border-color: #6366f1;
}
.ext-model-empty {
  font-size: 11.5px;
  color: #6b7280;
  padding: 6px 2px;
}
/* ===== 插件列表 ===== */
.ext-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px 14px;
}
.ext-card-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 8px;
  background: #262626;
  border: 1px solid #374151;
}
.ext-card-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  /* 左侧文字区自动收缩（min-w-0 + flex-1），右侧状态固定不被挤出 */
  flex: 1;
}
.ext-card-name {
  font-size: 12.5px;
  font-weight: 600;
  color: #f3f4f6;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ext-card-type {
  font-size: 10px;
  color: #9ca3af;
  text-transform: uppercase;
  letter-spacing: 0.4px;
}
.ext-status {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 600;
  color: #4ade80;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(74, 222, 128, 0.12);
  border: 1px solid rgba(74, 222, 128, 0.35);
}
.ext-empty {
  font-size: 11.5px;
  color: #6b7280;
  text-align: center;
  padding: 10px 0 4px;
}
.ext-spinner {
  width: 12px;
  height: 12px;
  border: 2px solid rgba(255, 255, 255, 0.5);
  border-top-color: #fff;
  border-radius: 50%;
  animation: ext-spin 0.8s linear infinite;
}
@keyframes ext-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
