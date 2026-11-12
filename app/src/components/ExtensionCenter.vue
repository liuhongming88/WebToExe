<!-- 扩展中心：插件与免费大模型网关入口。
     Popover 版：从侧边栏「扩展中心」按钮向上展开的气泡卡片（父级须为 relative）。
     V6.2.0 网关原生化：网关内嵌在主程序里（与主程序同生共死，软件开即在线），
     不再读 gateway.json、不再探测/拉起外挂网关——直接写死默认基址并调 GET /v1/models。 -->
<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from "vue";
import { storeToRefs } from "pinia";
import { open } from "@tauri-apps/plugin-dialog";
import { usePluginStore } from "../stores/pluginStore";
import { useDevmodeStore } from "../stores/devmode";
import { useWebchatStore } from "../stores/webchat";
import { useAutoScavengeStore } from "../stores/autoScavenge";
import { useSecurityStore } from "../stores/security";
import { useUsageStore } from "../stores/usage";
import UsagePanel from "./common/UsagePanel.vue";
import { api, errMsg, type Provider, type PluginInfo } from "../api/invoke";

// v-model:visible 受控协议：由侧边栏按钮切换显隐
const props = defineProps<{ visible: boolean }>();
const emit = defineEmits<{ (e: "update:visible", v: boolean): void }>();

/** 内嵌网关默认基址（V6.2.0 写死，不读 gateway.json；网关与主程序同生共死） */
const GATEWAY_BASE = "http://127.0.0.1:8787/v1";
/**
 * 免 Key token 占位（V6.3 安全加固已废除真实 sk-free）：
 * 网关启动自签发动态 token，客户端经 Rust IPC 时由后端对本地网关自动替换
 * （brain.effective_gateway_key），此值仅作占位、不再被网关信任。
 */
const GATEWAY_KEY = "sk-free";

/**
 * 把内嵌网关写进大模型配置（brain.json 的 providers），让模型下拉框能读到模型。
 * baseUrl 写死为默认值（不读 gateway.json）；apiKey 由后端对本地网关自动注入动态 token。
 */
async function applyGatewayToBrainConfig() {
  const cfg = await api.getBrainConfig();
  const id = "dsh-free";
  const existing = cfg.providers.find((p) => p.id === id);
  const provider: Provider = {
    id,
    name: "DSH 免费大模型网关",
    baseUrl: GATEWAY_BASE,
    apiKey: GATEWAY_KEY,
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

const pluginStore = usePluginStore();
// 前端防线②：插件风险判定（作者白名单 + runExe 能力），非官方/未签名插件标红并在运行前强制确认
const security = useSecurityStore();
/** 插件风险等级（模板里直接调用，纯函数无副作用） */
function riskOf(p: PluginInfo) {
  return security.pluginRisk(p);
}
// 今日免费额度：常驻小进度条在网关 Hero 里，点开看完整看板
const usage = useUsageStore();
const usageOpen = ref(false);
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

// 一键网页转插件：RPA 探测 → extractDom → 后端生成符合契约的插件并安装
const webToolLoading = ref(false);
const webToolMsg = ref<{ ok: boolean; text: string } | null>(null);

// 一键本地 EXE 转插件：选 exe → 配置表单 → 生成插件（get_system_prompt 感知 + runExe 调用）
const exeDialogOpen = ref(false);
const exeLoading = ref(false);
const exeMsg = ref<{ ok: boolean; text: string } | null>(null);
const exeDraft = ref<{
  exePath: string;
  name: string;
  description: string;
  exeArgs: string;
  toolType: "skill" | "toolchain";
}>({ exePath: "", name: "", description: "", exeArgs: "", toolType: "skill" });
const runningPluginId = ref("");

// 主脑自主吞噬（V6.3 Auto-Scavenge）：统一数据源在 autoScavenge 全局 store。
// 扩展中心这里只负责「输入 + 提交」，搜索/封装/候选弹窗/结果展示全由全局气泡接管，
// 保证扩展中心、Rust 主脑移交、网页 RPA 标记三条入口走同一套流程。
const autoStore = useAutoScavengeStore();
const { keyword: autoKeyword, loading: autoLoading } = storeToRefs(autoStore);

// 展开/收起：联动子 Webview 遮罩。原生绘制层永远盖在 HTML 之上（web_chat 是原生 Tauri
// Webview，CSS z-index 对它无效），弹窗打开时必须 setOverlay 隐藏网页，否则会被盖死。
// 展开时顺带刷新插件列表 + 读回网关配置并自动拉取模型列表（重新拉取，不依赖旧内存数组）。
watch(
  () => props.visible,
  (v) => {
    if (v) {
      void webchat.setOverlay(true);
      pluginStore.fetchPlugins();
      // 读回网关配置（供开发者终端/设置页显示）；内嵌网关必定在线，直接拉模型列表
      void dev.loadGateway();
      void loadGatewayModels();
      // 今日免费额度：打开扩展中心即向网关要一次（后端未提供接口时保持本机估算）
      void usage.sync();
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
  // 网关内嵌在主程序里（同生共死，软件开即在线），直接写死默认基址拉取，无需探测
  const base = GATEWAY_BASE;
  const key = GATEWAY_KEY;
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
      // 安装成功：直接写入内嵌网关配置（brain.json providers），下拉框即读模型；
      // 网关与主程序同生共死，无需探测/拉起。
      await applyGatewayToBrainConfig();
      installMsg.value = {
        ok: true,
        text: "✓ 已安装 provider-dsh-free，已接入内嵌网关（下拉框可读模型）",
      };
      // 装完插件顺带拉取 30 款免费模型，填充模型下拉
      void loadGatewayModels();
    }
    // 无论成败，重新拉取列表同步状态
    void pluginStore.fetchPlugins();
  } finally {
    isInstalling.value = false;
  }
};

/** 一键网页转插件：抓取右侧已挂载网页的精简 DOM → 生成 plugin.json + index.mjs + dom.html
 *  → zip 安装 → 刷新插件列表。网页未挂载时给友好提示。 */
async function webToPlugin() {
  webToolLoading.value = true;
  webToolMsg.value = null;
  try {
    if (!webchat.mounted) {
      webToolMsg.value = {
        ok: false,
        text: "请先在右侧打开一个网页（AI 对话/站点），再执行转插件",
      };
      return;
    }
    // RPA 探测：抓取网页精简 DOM（过滤脚本样式，≤5000 字符）
    const dom = await webchat.extractDom(10000);
    if (!dom || !dom.trim()) {
      webToolMsg.value = { ok: false, text: "未抓到有效 DOM，请先让网页加载完成再重试" };
      return;
    }
    const info = await api.webToPlugin(dom);
    webToolMsg.value = {
      ok: true,
      text: `✓ 已生成并安装插件「${info.name}」（${info.id}）· 方法 ${info.methods.join("/")}`,
    };
    void pluginStore.fetchPlugins();
  } catch (e) {
    webToolMsg.value = { ok: false, text: `转插件失败：${errMsg(e)}` };
  } finally {
    webToolLoading.value = false;
  }
}

/** 选择本地 exe 文件，填入配置表单草稿并打开配置弹窗 */
async function pickExe() {
  const selected = await open({
    multiple: false,
    filters: [{ name: "可执行文件", extensions: ["exe"] }],
  });
  if (typeof selected !== "string") return; // 用户取消
  const file = selected.split(/[\\/]/).pop() ?? selected;
  exeDraft.value = {
    exePath: selected,
    name: file.replace(/\.exe$/i, ""),
    description: "",
    exeArgs: "",
    toolType: "skill",
  };
  exeMsg.value = null;
  exeDialogOpen.value = true;
}

/** 提交配置：调后端 exe_to_plugin 生成并安装插件，成功后刷新列表 */
async function submitExeToPlugin() {
  const d = exeDraft.value;
  if (!d.exePath) {
    exeMsg.value = { ok: false, text: "请先选择 exe 文件" };
    return;
  }
  if (!d.name.trim()) {
    exeMsg.value = { ok: false, text: "请填写工具名称" };
    return;
  }
  // 前端防线②：把任意 exe 封装成插件 = 授权主脑随时拉起它，导入前必须明确确认
  const go = await security.request({
    title: "确认把该 EXE 封装为插件？",
    subtitle: "封装后主脑可以随时调用它，该程序将以你的用户权限在本机运行。",
    items: [
      `程序路径：${d.exePath}`,
      `插件名称：${d.name.trim()}`,
      "仅导入你自己信任的程序；来源不明的 exe 可能窃取文件或联网外传数据",
    ],
    level: "warn",
    confirmText: "我确认该程序可信，继续封装",
  });
  if (!go) {
    exeMsg.value = { ok: false, text: "已取消封装（风险未确认）" };
    return;
  }
  exeLoading.value = true;
  exeMsg.value = null;
  try {
    const info = await api.exeToPlugin({
      exePath: d.exePath,
      name: d.name.trim(),
      description: d.description.trim() || undefined,
      exeArgs: d.exeArgs.trim() || undefined,
      toolType: d.toolType,
    });
    exeDialogOpen.value = false;
    exeMsg.value = {
      ok: true,
      text: `✓ 已生成插件「${info.name}」（${info.id} · ${info.type}）· 方法 ${info.methods.join("/")}`,
    };
    void pluginStore.fetchPlugins();
  } catch (e) {
    exeMsg.value = { ok: false, text: `导入失败：${errMsg(e)}` };
  } finally {
    exeLoading.value = false;
  }
}

// ================= 主脑自主吞噬（V6.3 Auto-Scavenge） =================
// 一句话搜索 + 封装：用户说「把 Trae 装进来」→ 提取 Trae → 本机白名单目录搜索
// → 唯一候选直接封装成 skill 插件；多个候选弹窗确认；零命中报错。黑名单在 Rust 侧双保险。
// 逻辑已上收至 autoScavenge 全局 store（与 Rust 主脑移交 / 网页 RPA 标记共用一套编排）。

/** 输入框提交：交给全局 store 跑搜索+封装，结果由全局气泡展示 */
function submitAutoInstall() {
  void autoStore.runFlow(autoKeyword.value, "ext");
}

/** 运行 exe 插件（验证 runExe 通道）：调 call_plugin_method 拉起插件进程跑 exe */
async function runExePlugin(p: PluginInfo) {
  // 前端防线②：非官方 / 未签名插件，运行前必须让用户明确确认（Rust 侧还有黑名单 + 沙箱兜底）
  const verdict = security.pluginRisk(p);
  if (verdict.level !== "ok") {
    const go = await security.request({
      title: `即将运行${verdict.level === "danger" ? "非官方" : "未签名"}插件「${p.name}」`,
      subtitle: "该插件会在你的电脑上拉起可执行文件，拥有与你本人同等的文件与网络权限。",
      items: verdict.reasons,
      level: verdict.level === "danger" ? "danger" : "warn",
      confirmText: "我确认来源可信，继续运行",
    });
    if (!go) {
      exeMsg.value = { ok: false, text: `已取消运行「${p.name}」（风险未确认）` };
      return;
    }
  }
  runningPluginId.value = p.id;
  exeMsg.value = null;
  try {
    const r = await api.callPluginMethod({
      pluginId: p.id,
      method: "runExe",
      params: { args: [] },
      id: Date.now(),
      streamEvent: undefined,
    });
    if (r.ok) {
      const res = (r.result ?? {}) as { stdout?: string; stderr?: string; code?: number };
      const out = (res.stdout ?? "").slice(0, 120) || "(无输出)";
      exeMsg.value = {
        ok: true,
        text: `「${p.name}」运行完成：exit=${res.code ?? "?"} · ${out}`,
      };
    } else {
      exeMsg.value = { ok: false, text: `「${p.name}」运行失败：${r.error?.message ?? "未知错误"}` };
    }
  } catch (e) {
    exeMsg.value = { ok: false, text: `调用失败：${errMsg(e)}` };
  } finally {
    runningPluginId.value = "";
  }
}

function closeModal() {
  emit("update:visible", false);
}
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
        <div class="ext-hero-desc">一键安装官方 Provider，内嵌网关随程序常驻在线</div>
        <!-- 今日免费额度常驻小进度条：点开看完整看板（请求次数 / Token / 重置时间） -->
        <div
          class="ext-usage"
          :class="{ warn: usage.warning, over: usage.exhausted }"
          :title="`${usage.sourceLabel} · 点击查看今日免费额度明细`"
          @click="usageOpen = true"
        >
          <span class="ext-usage-label">今日额度</span>
          <span class="ext-usage-bar">
            <i :style="{ width: Math.max(usage.requestPct, usage.tokenPct) + '%' }"></i>
          </span>
          <span class="ext-usage-num">
            {{ usage.requests }}/{{ usage.limitRequests }} 次 · {{ (usage.tokens / 1000).toFixed(1) }}k/{{
              Math.round(usage.limitTokens / 1000)
            }}k
          </span>
        </div>
        <button
          class="ext-hero-btn"
          :disabled="isInstalling"
          @click="installFreeFromGitee"
        >
          <span v-if="isInstalling" class="ext-spinner" />
          <span v-else class="ext-glow">⚡</span>
          {{ isInstalling ? "正在安装…" : "一键免费获取" }}
        </button>
        <div v-if="installMsg" :class="['ext-msg', installMsg.ok ? 'ok' : 'err']">
          {{ installMsg.text }}
        </div>
      </div>

      <!-- 🤖 主脑自主吞噬（V6.3 最显眼入口）：一句话搜索+封装——说「把 Trae 装进来」→ 本机白名单目录搜索 → 弹窗确认 -->
      <div class="ext-exe-tool ext-auto-hero">
        <div class="ext-exe-tool-row">
          <span class="ext-exe-tool-title">🤖 主脑自主吞噬</span>
          <span class="ext-auto-badge">一句话装软件</span>
        </div>
        <div class="ext-exe-auto-row">
          <input
            v-model="autoKeyword"
            class="ext-exe-input"
            placeholder="如 把 Trae 装进来 / ffmpeg"
            @keyup.enter="submitAutoInstall"
          />
          <button class="ext-exe-tool-btn" :disabled="autoLoading" @click="submitAutoInstall">
            <span v-if="autoLoading" class="ext-spinner" />
            {{ autoLoading ? "吞噬中…" : "一键吞噬" }}
          </button>
        </div>
        <div class="ext-exe-hint">
          输入软件名 → 平台自动搜索 <code>Program Files</code> / <code>AppData</code> 等白名单目录，
          唯一命中直接封装，多个命中弹窗确认。系统高危工具（cmd/powershell/regedit 等）已被平台黑名单拦截。
        </div>
      </div>

      <!-- 网关模型下拉：连接后自动拉取 30 款免费模型，默认选第一款，发送带此模型 ID -->
      <div class="ext-model">
        <div class="ext-model-head">
          <span class="ext-model-title">免费模型（{{ gatewayModels.length }}）</span>
          <button
            class="ext-model-refresh"
            :disabled="modelLoading"
            title="重新拉取模型列表"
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
        <div v-else class="ext-model-empty">点「🔄」拉取 30 款免费模型</div>
        <div v-if="modelMsg" :class="['ext-msg', modelMsg.startsWith('✅') ? 'ok' : 'err']">
          {{ modelMsg }}
        </div>
      </div>

      <!-- 一键网页转插件：抓当前网页 DOM → 生成契约插件并安装 -->
      <div class="ext-web-tool">
        <div class="ext-web-tool-row">
          <span class="ext-web-tool-title">🌐 网页 → 插件</span>
          <button
            class="ext-web-tool-btn"
            :disabled="webToolLoading"
            :title="webchat.mounted ? '抓取右侧网页 DOM 生成插件' : '需先挂载右侧网页'"
            @click="webToPlugin"
          >
            <span v-if="webToolLoading" class="ext-spinner" />
            {{ webToolLoading ? "生成中…" : "一键网页转插件" }}
          </button>
        </div>
        <div v-if="webToolMsg" :class="['ext-msg', webToolMsg.ok ? 'ok' : 'err']">
          {{ webToolMsg.text }}
        </div>
      </div>

      <!-- 一键本地 EXE 转插件：选 exe → 配置 → 生成契约插件（get_system_prompt 感知 + runExe 调用） -->
      <div class="ext-exe-tool">
        <div class="ext-exe-tool-row">
          <span class="ext-exe-tool-title">📦 本地 EXE → 插件</span>
          <button class="ext-exe-tool-btn" @click="pickExe">导入本地 EXE</button>
        </div>
        <div class="ext-exe-hint">
          例：导入 <code>git.exe</code> · 用途「查看代码版本」· 默认参数 <code>status</code> → 主脑即可帮你查 Git 状态
        </div>
        <div v-if="exeMsg" :class="['ext-msg', exeMsg.ok ? 'ok' : 'err']">
          {{ exeMsg.text }}
        </div>
      </div>

      <!-- 插件列表：单列紧凑卡片 -->
      <div class="ext-list">
        <div v-for="p in pluginStore.plugins" :key="p.id" class="ext-card-item">
          <div class="ext-card-info">
            <span class="ext-card-name">{{ p.name }}</span>
            <span class="ext-card-type">{{ p.type }}</span>
            <!-- 风险徽标：非官方来源标红、未签名标黄，悬停看具体原因 -->
            <span
              v-if="riskOf(p).level !== 'ok'"
              class="ext-risk"
              :class="riskOf(p).level"
              :title="riskOf(p).reasons.join('\n')"
            >
              ⚠️ {{ riskOf(p).level === "danger" ? "风险插件" : "未签名" }}
            </span>
          </div>
          <button
            v-if="p.methods.includes('runExe')"
            class="ext-run-btn"
            :disabled="runningPluginId === p.id"
            :title="'运行 ' + p.name"
            @click="runExePlugin(p)"
          >
            {{ runningPluginId === p.id ? "运行中…" : "▶ 运行" }}
          </button>
          <span class="ext-status">已装</span>
        </div>
        <div v-if="!pluginStore.plugins.length" class="ext-empty">
          暂无插件 · 点击上方「一键免费获取」安装
        </div>
      </div>

      <!-- EXE 配置弹窗：选择 exe 后填写名称/描述/默认参数/类型 -->
      <div v-if="exeDialogOpen" class="ext-exe-modal" @click.self="exeDialogOpen = false">
        <div class="ext-exe-modal-card">
          <div class="ext-exe-modal-title">导入本地 EXE → 插件</div>
          <label class="ext-exe-field">
            <span class="ext-exe-label">工具名称 *</span>
            <input v-model="exeDraft.name" class="ext-exe-input" placeholder="如 ffmpeg / 批量处理脚本" />
          </label>
          <label class="ext-exe-field">
            <span class="ext-exe-label">用途描述</span>
            <textarea
              v-model="exeDraft.description"
              class="ext-exe-input ext-exe-textarea"
              placeholder="这个工具是干嘛的？（主脑将据此感知并调用）"
            ></textarea>
          </label>
          <label class="ext-exe-field">
            <span class="ext-exe-label">默认调用参数</span>
            <input v-model="exeDraft.exeArgs" class="ext-exe-input" placeholder="如 -i input.mp4 output.mp4（空格分隔，可留空）" />
          </label>
          <label class="ext-exe-field">
            <span class="ext-exe-label">插件类型</span>
            <select v-model="exeDraft.toolType" class="ext-exe-input">
              <option value="skill">skill（推荐 · 主脑感知并调用）</option>
              <option value="toolchain">toolchain（参与编译参数）</option>
            </select>
          </label>
          <div class="ext-exe-modal-actions">
            <button class="ext-exe-cancel" :disabled="exeLoading" @click="exeDialogOpen = false">取消</button>
            <button class="ext-exe-confirm" :disabled="exeLoading" @click="submitExeToPlugin">
              <span v-if="exeLoading" class="ext-spinner" />
              {{ exeLoading ? "生成中…" : "生成插件" }}
            </button>
          </div>
        </div>
      </div>

      <!-- 主脑自主吞噬候选弹窗已上收至全局 AutoScavengeBubble（常驻应用根），
           扩展中心关闭时也能接住 Rust 主脑移交 / 网页 RPA 标记的候选确认。 -->
      <!-- 今日免费额度完整看板（点 Hero 里的进度条打开） -->
      <UsagePanel v-model:open="usageOpen" />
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
/* 今日免费额度小条：让用户对消耗有感知（点击打开完整看板） */
.ext-usage {
  display: flex; align-items: center; gap: 6px;
  margin: 6px 0 8px; padding: 5px 8px;
  border-radius: 8px; cursor: pointer;
  border: 1px solid rgba(77, 141, 255, 0.28);
  background: rgba(77, 141, 255, 0.08);
  transition: border-color 0.15s, background 0.15s;
}
.ext-usage:hover { border-color: var(--accent); background: rgba(77, 141, 255, 0.16); }
.ext-usage-label { font-size: 10.5px; color: #cfd8e6; flex-shrink: 0; }
.ext-usage-bar {
  flex: 1; min-width: 30px; height: 5px; border-radius: 999px;
  background: rgba(255, 255, 255, 0.12); overflow: hidden;
}
.ext-usage-bar i {
  display: block; height: 100%; border-radius: 999px;
  background: linear-gradient(90deg, #4d8dff, #78b3ff);
  transition: width 0.35s ease;
}
.ext-usage-num { font-size: 10.5px; color: #9ca3af; flex-shrink: 0; font-variant-numeric: tabular-nums; }
.ext-usage.warn { border-color: rgba(255, 179, 64, 0.5); background: rgba(255, 179, 64, 0.1); }
.ext-usage.warn .ext-usage-bar i { background: linear-gradient(90deg, #ffb340, #ffd08a); }
.ext-usage.over { border-color: rgba(255, 77, 79, 0.5); background: rgba(255, 77, 79, 0.12); }
.ext-usage.over .ext-usage-bar i { background: linear-gradient(90deg, #ff4d4f, #ff8b8d); }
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
/* ===== 一键网页转插件 ===== */
.ext-web-tool {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px 0;
}
.ext-web-tool-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ext-web-tool-title {
  font-size: 12px;
  font-weight: 600;
  color: #6ee7b7;
}
.ext-web-tool-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid rgba(110, 231, 183, 0.35);
  border-radius: 7px;
  background: rgba(16, 185, 129, 0.12);
  color: #6ee7b7;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: filter 0.15s, transform 0.1s;
}
.ext-web-tool-btn:hover:not(:disabled) {
  filter: brightness(1.15);
  transform: translateY(-1px);
}
.ext-web-tool-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}
/* ===== 一键本地 EXE 转插件 ===== */
.ext-exe-tool {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px 0;
}
.ext-exe-tool-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ext-exe-tool-title {
  font-size: 12px;
  font-weight: 600;
  color: #fbbf24;
}
.ext-exe-tool-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid rgba(251, 191, 36, 0.35);
  border-radius: 7px;
  background: rgba(245, 158, 11, 0.12);
  color: #fbbf24;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: filter 0.15s, transform 0.1s;
}
.ext-exe-tool-btn:hover {
  filter: brightness(1.15);
  transform: translateY(-1px);
}
.ext-exe-tool-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
  transform: none;
}
/* 主脑自主吞噬：输入行 + 候选列表 */
.ext-exe-auto-row {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}
.ext-exe-auto-row .ext-exe-input {
  flex: 1;
  min-width: 0;
}
.ext-auto-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 10px 0;
  max-height: 220px;
  overflow-y: auto;
}
.ext-auto-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 9px;
  border: 1px solid rgba(107, 114, 128, 0.35);
  border-radius: 7px;
  background: #1f2937;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.ext-auto-item:hover {
  border-color: rgba(251, 191, 36, 0.5);
  background: #273244;
}
.ext-auto-item:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.ext-auto-item-name {
  font-size: 11.5px;
  font-weight: 600;
  color: #e5e7eb;
  flex-shrink: 0;
}
.ext-auto-item-path {
  font-size: 10px;
  color: #6b7280;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
  direction: rtl;
}
.ext-exe-hint {
  font-size: 10.5px;
  line-height: 1.5;
  color: #6b7280;
  padding: 2px 2px 0;
}
.ext-exe-hint code {
  padding: 0 3px;
  border-radius: 4px;
  background: #374151;
  color: #fbbf24;
  font-size: 10px;
}
/* 插件卡片「▶ 运行」按钮（exe 插件） */
.ext-run-btn {
  flex-shrink: 0;
  padding: 4px 8px;
  border: 1px solid rgba(96, 165, 250, 0.35);
  border-radius: 6px;
  background: rgba(59, 130, 246, 0.12);
  color: #93c5fd;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
}
.ext-run-btn:hover:not(:disabled) {
  filter: brightness(1.15);
}
.ext-run-btn:disabled {
  opacity: 0.6;
  cursor: wait;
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
/* 风险徽标：danger 标红（非官方来源）/ warn 标黄（未签名），悬停显示具体原因 */
.ext-risk {
  padding: 1px 6px; border-radius: 999px;
  font-size: 10px; font-weight: 600; white-space: nowrap;
  cursor: help;
}
.ext-risk.danger {
  color: #ff6b6d;
  border: 1px solid rgba(255, 77, 79, 0.45);
  background: rgba(255, 77, 79, 0.14);
}
.ext-risk.warn {
  color: #ffb340;
  border: 1px solid rgba(255, 179, 64, 0.42);
  background: rgba(255, 179, 64, 0.12);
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
/* ===== EXE 配置弹窗（fixed 全屏遮罩，避开 ext-card 的 overflow 裁剪） ===== */
.ext-exe-modal {
  position: fixed;
  inset: 0;
  z-index: 10000;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.ext-exe-modal-card {
  width: 100%;
  max-width: 380px;
  background: #1e1e1e;
  border: 1px solid #374151;
  border-radius: 12px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.55);
  color: #e5e7eb;
}
.ext-exe-modal-title {
  font-size: 13.5px;
  font-weight: 700;
  color: #fbbf24;
}
.ext-exe-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ext-exe-label {
  font-size: 11px;
  color: #9ca3af;
}
.ext-exe-input {
  width: 100%;
  padding: 7px 10px;
  border-radius: 7px;
  border: 1px solid #374151;
  background: #262626;
  color: #f3f4f6;
  font-size: 12px;
  outline: none;
  box-sizing: border-box;
}
.ext-exe-input:focus {
  border-color: #f59e0b;
}
.ext-exe-textarea {
  min-height: 56px;
  resize: vertical;
}
.ext-exe-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
.ext-exe-cancel {
  padding: 6px 14px;
  border: 1px solid #374151;
  border-radius: 7px;
  background: transparent;
  color: #9ca3af;
  font-size: 12px;
  cursor: pointer;
}
.ext-exe-confirm {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 14px;
  border: none;
  border-radius: 7px;
  background: linear-gradient(90deg, #f59e0b, #fbbf24);
  color: #1e1e1e;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.ext-exe-confirm:disabled {
  opacity: 0.6;
  cursor: wait;
}
</style>
