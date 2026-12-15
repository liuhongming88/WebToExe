<script setup lang="ts">
// 万物皆可插件全局气泡（V6.3）：网页 RPA 标记 / Rust 主脑移交 / 扩展中心触发后，
// 在全局浮层里完成「确认 → 候选 → 结果」三段式交互。
// 原生 Webview 图层永远盖住同矩形 HTML，故显示期间驱动 webchat.setToastOverlay 临时隐藏网页。
import { watch, onBeforeUnmount, computed } from "vue";
import { listen } from "@tauri-apps/api/event";
import { useAutoScavengeStore } from "../../stores/autoScavenge";
import { useDevmodeStore } from "../../stores/devmode";
import { useWebchatStore } from "../../stores/webchat";

const auto = useAutoScavengeStore();
const dev = useDevmodeStore();
const webchat = useWebchatStore();

// V9.3.1 open_app 运行侧安全确认：黄卡上醒目展示将拉起的可执行文件路径，
// 而不是只泛化写「执行 open_app」让用户看不到具体跑了什么。
const openAppTarget = computed<string | null>(() => {
  const pt = auto.pendingTool;
  if (pt?.toolName !== "open_app") return null;
  const t = pt.args?.target;
  return typeof t === "string" && t.trim() ? t : null;
});

// 专业模式下平台对用户隐形：绝不渲染任何黄卡/气泡。仅开发者模式才显示平台交互浮层。
watch(
  () => dev.enabled && auto.stage !== "idle",
  (active) => void webchat.setToastOverlay(active),
  { immediate: true },
);

// Rust 主脑移交（brain.rs AutoInstallExe → plugin://auto-install）：本组件常驻应用根，
// 事件在这里接管而不是扩展中心（扩展中心是弹层，关闭时收不到事件）。
let unlistenBrain: (() => void) | null = null;
void listen<{ taskId?: string; keyword?: string }>("plugin://auto-install", (event) => {
  const kw = event.payload?.keyword;
  if (kw) void auto.runFlow(kw, "brain");
}).then((un) => (unlistenBrain = un));

onBeforeUnmount(() => {
  void webchat.setToastOverlay(false);
  unlistenBrain?.();
});
</script>

<template>
  <!-- 只有开发者模式 + 非 idle 时才渲染，且必须高于一切 HTML 浮层 -->
  <div v-if="dev.enabled && auto.stage !== 'idle'" class="scav-bubble-host">
    <div class="scav-card">
      <!-- 确认阶段：等用户允许 -->
      <div v-if="auto.stage === 'confirm'" class="scav-body">
        <div class="scav-title">🤖 万物皆可插件 · 主脑请求封装</div>
        <div class="scav-text">
          检测到主脑想要接入新软件：<b class="scav-kw">「{{ auto.pendingKeyword }}」</b>，是否允许平台搜索本机并封装为插件？
        </div>
        <div class="scav-actions">
          <button class="scav-btn reject" :disabled="auto.loading" @click="auto.rejectConfirm()">拒绝</button>
          <button class="scav-btn allow" :disabled="auto.loading" @click="auto.allowConfirm()">
            <span v-if="auto.loading" class="scav-spinner" />
            {{ auto.loading ? "封装中…" : "允许，装进插件库" }}
          </button>
        </div>
      </div>

      <!-- 候选阶段：多个命中让用户选 -->
      <div v-else-if="auto.stage === 'picking'" class="scav-body">
        <div class="scav-title">🤖 主脑发现多个候选（{{ auto.candidates.length }} 个）</div>
        <div class="scav-text">关键字「{{ auto.pendingKeyword }}」命中多个可执行文件，请确认要封装哪一个：</div>
        <div class="scav-list">
          <button
            v-for="c in auto.candidates"
            :key="c.path"
            class="scav-item"
            :disabled="!!auto.picking"
            @click="auto.confirmChoice(c.path)"
          >
            <span class="scav-item-name">{{ c.name }}</span>
            <span class="scav-item-path">{{ c.path }}</span>
            <span v-if="auto.picking === c.path" class="scav-spinner" />
          </button>
        </div>
        <div class="scav-actions">
          <button class="scav-btn reject" :disabled="!!auto.picking" @click="auto.cancelPicking()">取消</button>
        </div>
      </div>

      <!-- V8.0 能力缺口自主补全：GitHub 候选黄卡（等用户允许/拒绝） -->
      <div v-else-if="auto.stage === 'github_confirm' && auto.pendingGithubRepo" class="scav-body">
        <div class="scav-title">🧩 能力缺口自主补全 · 发现开源技能</div>
        <div class="scav-text">
          主脑任务「<b class="scav-kw">{{ auto.pendingTask }}</b>」缺少能力
          <b class="scav-kw">「{{ auto.pendingKeyword }}」</b>，GitHub 候选如下：
        </div>
        <div class="scav-list">
          <div class="scav-item">
            <span class="scav-item-name">{{ auto.pendingGithubRepo.fullName }} · ⭐ {{ auto.pendingGithubRepo.stars }}</span>
            <span class="scav-item-path">{{ auto.pendingGithubRepo.description }}</span>
            <span class="scav-item-path">评估：{{ auto.pendingGithubRepo.reason }}</span>
          </div>
        </div>
        <div class="scav-actions">
          <button class="scav-btn reject" :disabled="auto.loading" @click="auto.rejectGithubInstall()">拒绝</button>
          <button class="scav-btn allow" :disabled="auto.loading" @click="auto.allowGithubInstall()">
            <span v-if="auto.loading" class="scav-spinner" />
            {{ auto.loading ? "安装中…" : "允许并安装" }}
          </button>
        </div>
      </div>

      <!-- DSH 插件市场黄卡（等用户允许/拒绝）：只出候选，绝不自动安装 -->
      <div v-else-if="auto.stage === 'dsh_confirm' && auto.pendingDsh" class="scav-body">
        <div class="scav-title">🧩 能力缺口补全 · 请求接入插件</div>
        <div class="scav-text">
          老板，为了完成您的需求「<b class="scav-kw">{{ auto.pendingDsh.task || "当前任务" }}</b>」，
          我找到了一个名为 <b class="scav-kw">{{ auto.pendingDsh.plugin.title }}（{{ auto.pendingDsh.plugin.name }}）</b> 的插件。
        </div>
        <div class="scav-text"><b>允许我接入它并继续干活吗？</b></div>
        <div class="scav-list">
          <div class="scav-item">
            <span class="scav-item-name">
              v{{ auto.pendingDsh.plugin.latestVersion || "?" }} ·
              {{ auto.pendingDsh.plugin.sourceType === "git" ? "Git 源" : "npm 源" }} · ⭐ {{ auto.pendingDsh.plugin.stars }}
            </span>
            <span class="scav-item-path">
              作者：{{ auto.pendingDsh.plugin.author || "未知" }} · {{ auto.pendingDsh.plugin.description }}
            </span>
            <span class="scav-item-path">将执行：<code>{{ auto.pendingDsh.command }}</code></span>
          </div>
        </div>
        <div class="scav-warn">
          ⚠ 将运行社区 npm 包（DSH Market 社区索引，install-unverified 条目未经官方验证）。
          接入 = 生成 MCP 插件并启动；若握手失败（load_failed）说明它不是 MCP server，可在「已安装」卸载。
        </div>
        <div class="scav-actions">
          <button class="scav-btn reject" :disabled="auto.loading" @click="auto.rejectDshInstall()">拒绝</button>
          <button class="scav-btn allow" :disabled="auto.loading" @click="auto.allowDshInstall()">
            <span v-if="auto.loading" class="scav-spinner" />
            {{ auto.loading ? "接入中…" : "允许并接入" }}
          </button>
        </div>
      </div>

      <!-- Tool 权限审批黄卡（开发者模式 runPermission gate） -->
      <div v-else-if="auto.stage === 'tool_confirm' && auto.pendingTool" class="scav-body">
        <div class="scav-title">
          {{ auto.pendingTool.risk === "high" ? "⚠️ 高危操作请求执行" : "🛡️ 中危操作请求执行" }}
        </div>
        <div class="scav-text">
          老板，Agent 想执行 <b class="scav-kw">{{ auto.pendingTool.toolName }}</b>
          （{{ auto.pendingTool.risk === "high" ? "高危" : "中危" }}操作），
          这会在本机直接运行。
        </div>
        <div class="scav-list">
          <div class="scav-item">
            <span class="scav-item-name">工具：{{ auto.pendingTool.toolName }}</span>
            <span class="scav-item-path">
              参数：<code>{{ JSON.stringify(auto.pendingTool.args).slice(0, 200) }}</code>
            </span>
          </div>
          <div v-if="openAppTarget" class="scav-item">
            <span class="scav-item-name">将运行：</span>
            <span class="scav-item-path"><code>{{ openAppTarget }}</code></span>
          </div>
        </div>
        <div class="scav-warn">
          {{
            auto.pendingTool.risk === "high"
              ? "⚠ 高危操作可能删除文件、执行系统命令或修改源代码。请确认后再点允许。"
              : "🛡 中危操作会写入或编译代码，但不会触及系统目录。"
          }}
        </div>
        <div class="scav-actions">
          <button class="scav-btn reject" @click="auto.rejectToolConfirm()">拒绝</button>
          <button class="scav-btn allow" @click="auto.allowToolConfirm()">允许执行</button>
        </div>
      </div>

      <!-- 执行中：runFlow 把 stage 置 done 但 result 尚未落地，此前这里是张空白卡片，
           用户完全看不到「生成技能」的加载。补一行人话 + 进度指示。 -->
      <div v-else-if="auto.loading" class="scav-body">
        <div class="scav-title">🧠 正在生成技能插件…</div>
        <div class="scav-text">
          正在搜索本机已安装的软件，并把它封装成主脑可调用的技能（SKILL）。
        </div>
        <div class="scav-progress">
          <span class="scav-spinner" /> 搜索本机 → 生成技能 → 装进插件库
        </div>
      </div>

      <!-- 结果阶段：成功 / 失败 -->
      <div v-else-if="auto.stage === 'done' && auto.result" class="scav-body">
        <div class="scav-title">{{ auto.result.ok ? "✅ 已装进插件库" : "❌ 封装未完成" }}</div>
        <div class="scav-text">{{ auto.result.text }}</div>
        <div class="scav-actions">
          <button class="scav-btn allow" @click="auto.dismiss()">知道了</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.scav-bubble-host {
  position: fixed;
  top: 56px;
  left: 50%;
  transform: translateX(-50%);
  /* 必须高于一切常规弹层：扩展中心（ExtensionHub）自身是 z-index 9999，
     确认卡原来只有 2100，从扩展中心里触发 DSH 一键接入 / 工具审批时
     黄卡被完全盖住 —— 用户看到的就是「点了没反应」（2026-11-18 实测）。
     平台最高层级为 100000/99999/99998 三个极端层，故取 99990：盖住所有
     常规弹层，仍让位于崩溃兜底/致命错误这类极端浮层。 */
  z-index: 99990;
  width: min(460px, calc(calc(100vw / var(--ui-scale, 1)) - 32px));
}
.scav-card {
  background: var(--bg-elevated);
  color: var(--text-main);
  border: 1px solid var(--border-color);
  border-radius: 14px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
  padding: 16px 18px;
  animation: scav-in 0.25s ease;
}
.scav-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.scav-title {
  font-size: 14px;
  font-weight: 700;
}
.scav-text {
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-sub);
  word-break: break-word;
}
.scav-item code {
  font-family: Consolas, monospace;
  color: var(--accent-color, #4f8cff);
  word-break: break-all;
}
/* DSH 黄卡警示行：黄底，与红卡/绿卡语义区分 */
.scav-warn {
  font-size: 12px;
  line-height: 1.6;
  color: #e8b34b;
  background: rgba(232, 179, 75, 0.12);
  border: 1px solid rgba(232, 179, 75, 0.35);
  border-radius: 8px;
  padding: 8px 10px;
  word-break: break-word;
}
.scav-kw {
  color: var(--accent-color, #4f8cff);
}
.scav-progress {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--accent-color, #4f8cff);
}
.scav-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 4px;
}
.scav-btn {
  padding: 7px 18px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--bg-base);
  color: var(--text-main);
  font-size: 13px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.scav-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.scav-btn.allow {
  background: var(--accent-color, #4f8cff);
  color: #fff;
  border-color: transparent;
}
.scav-btn.reject {
  background: transparent;
}
.scav-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 240px;
  overflow-y: auto;
}
.scav-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--bg-base);
  color: var(--text-main);
  cursor: pointer;
  text-align: left;
}
.scav-item:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.scav-item:hover:not(:disabled) {
  border-color: var(--accent-color, #4f8cff);
}
.scav-item-name {
  font-size: 13px;
  font-weight: 600;
}
.scav-item-path {
  font-size: var(--fs-12);
  color: var(--text-sub);
  word-break: break-all;
}
.scav-spinner {
  width: 12px;
  height: 12px;
  border: 2px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  display: inline-block;
  animation: scav-spin 0.7s linear infinite;
}
@keyframes scav-spin {
  to {
    transform: rotate(360deg);
  }
}
@keyframes scav-in {
  from {
    opacity: 0;
    transform: translateY(-8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
</style>
