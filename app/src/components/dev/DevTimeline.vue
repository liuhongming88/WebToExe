<script setup lang="ts">
/**
 * 开发者模式「对话流」（IDE 布局）。
 *
 * 从「终端时间脊柱」升级为对话消息流：
 *   - 用户输入 → 右侧气泡；
 *   - 连续正文 / 思考 → 一条助手消息（头像 + 名称 + Markdown 正文）；
 *   - 思考默认收起，流式时自动展开并显示呼吸点，结束后自动折叠；
 *   - 正文按 Markdown 实时渲染（代码卡片带复制按钮），流式期间关闭语法高亮保证跟手。
 *
 * 滚动容器、点击代理（文件胶囊 / 代码复制）、自动滚底仍在父组件 DevTerminal 的 .dev-out 上。
 */
import { computed, onUnmounted, ref } from "vue";
import ThinkingBubble from "./ThinkingBubble.vue";
import { renderDevMarkdown } from "../../utils/devMarkdown";

export interface TimelineLine {
  id: number;
  kind: string;
  text?: string;
}

type Part = { id: number; kind: "stream" | "reason"; text: string };
type UserBlock = { id: number; type: "user"; text: string };
type AssistantBlock = { id: number; type: "assistant"; parts: Part[] };
type Block = UserBlock | AssistantBlock;

const props = defineProps<{
  lines: TimelineLine[];
  /** 被截掉的历史行数（只显示末尾 tailLimit 行） */
  hiddenCount: number;
  tailLimit: number;
  /** 是否有任务在跑 */
  busy: boolean;
  /** 已展开的思考行 id（父组件持有） */
  expandedReasons: Set<number>;
}>();
const emit = defineEmits<{ "toggle-reason": [id: number] }>();

/** 用户输入行去掉旧的「> 」前缀，气泡本身已经表达「这是用户说的」 */
function reqText(text: string): string {
  return String(text ?? "").replace(/^>\s*/, "");
}

/** 把行流归并成消息块：req 独立成块，连续 stream/reason 归入同一条助手消息 */
const blocks = computed<Block[]>(() => {
  const out: Block[] = [];
  for (const l of props.lines) {
    if (l.kind === "req") {
      out.push({ id: l.id, type: "user", text: l.text ?? "" });
      continue;
    }
    if (l.kind !== "stream" && l.kind !== "reason") continue;
    const part: Part = { id: l.id, kind: l.kind, text: l.text ?? "" };
    const last = out[out.length - 1];
    if (last && last.type === "assistant") last.parts.push(part);
    else out.push({ id: l.id, type: "assistant", parts: [part] });
  }
  return out;
});

/** 最后一条助手消息才可能是「正在跑」的那条 */
const lastAssistant = computed<AssistantBlock | null>(() => {
  const last = blocks.value[blocks.value.length - 1];
  return last && last.type === "assistant" ? last : null;
});

/** 真正在流式增长的节点：只在最后一条助手消息里找 */
const livePartId = computed(() => {
  if (!props.busy) return -1;
  const parts = lastAssistant.value?.parts;
  return parts && parts.length ? parts[parts.length - 1].id : -1;
});
function isLivePart(id: number): boolean {
  return id === livePartId.value;
}
function isLastAssistant(b: AssistantBlock): boolean {
  return lastAssistant.value === b;
}

/** 已发送但模型还没吐第一个字：显示一条占位助手消息 */
const pending = computed(() => props.busy && !lastAssistant.value);

/** 思考展开：手动点开，或者正在流式思考时自动展开 */
function thinkOpen(id: number): boolean {
  return props.expandedReasons.has(id) || isLivePart(id);
}

/** 一条助手消息里「正文」部分（复制/导出时不含思考） */
function answerText(b: AssistantBlock): string {
  return b.parts
    .filter((p) => p.kind === "stream")
    .map((p) => p.text)
    .join("\n\n");
}

const copiedId = ref(-1);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;
function copyBlock(b: AssistantBlock) {
  const text = answerText(b);
  if (!text) return;
  try {
    void navigator.clipboard?.writeText(text).catch(() => {});
  } catch {
    /* 无剪贴板权限时静默：用户仍可手动选中复制 */
  }
  copiedId.value = b.id;
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => (copiedId.value = -1), 1600);
}
onUnmounted(() => {
  if (copiedTimer) clearTimeout(copiedTimer);
});
</script>

<template>
  <div class="tl">
    <div v-if="hiddenCount > 0" class="tl-fold">
      …（前 {{ hiddenCount }} 行已折叠，仅显示末尾 {{ tailLimit }} 行）
    </div>

    <template v-for="b in blocks" :key="b.id">
      <!-- 用户消息：右对齐气泡 -->
      <div v-if="b.type === 'user'" class="msg user">
        <div class="bubble">{{ reqText(b.text) }}</div>
      </div>

      <!-- 助手消息：头像 + 名称 + 思考 / Markdown 正文 -->
      <div v-else class="msg assistant" :class="{ live: busy && isLastAssistant(b) }">
        <div class="avatar" aria-hidden="true">W</div>
        <div class="msg-main">
          <div class="msg-meta">
            <span class="msg-name">WebToExeLhm Agent</span>
            <span v-if="busy && isLastAssistant(b)" class="msg-state">
              <i class="state-dot" />生成中
            </span>
          </div>
          <template v-for="p in b.parts" :key="p.id">
            <ThinkingBubble
              v-if="p.kind === 'reason'"
              :open="thinkOpen(p.id)"
              :chars="p.text.length"
              :live="isLivePart(p.id)"
              @toggle="emit('toggle-reason', p.id)"
            >{{ p.text }}</ThinkingBubble>
            <div v-else class="md" v-html="renderDevMarkdown(p.text, isLivePart(p.id))" />
          </template>
          <span v-if="busy && isLastAssistant(b)" class="cursor" aria-hidden="true">▍</span>
          <div v-if="answerText(b)" class="msg-acts">
            <button
              class="act"
              :class="{ done: copiedId === b.id }"
              :title="copiedId === b.id ? '已复制' : '复制这条回复'"
              @click="copyBlock(b)"
            >
              <svg v-if="copiedId !== b.id" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" />
              </svg>
              <span>{{ copiedId === b.id ? "已复制" : "复制" }}</span>
            </button>
          </div>
        </div>
      </div>
    </template>

    <!-- 已发送、首 token 还没到：占位助手消息，避免界面看起来没反应 -->
    <div v-if="pending" class="msg assistant pending">
      <div class="avatar" aria-hidden="true">W</div>
      <div class="msg-main">
        <div class="msg-meta">
          <span class="msg-name">WebToExeLhm Agent</span>
          <span class="msg-state"><i class="state-dot" />生成中</span>
        </div>
        <div class="pending-row">
          <span class="p-dots" aria-hidden="true"><i /><i /><i /></span>
          <span>正在思考…</span>
        </div>
      </div>
    </div>

    <!-- 尾部插槽：父组件把「主脑提问面板」等放在对话末尾 -->
    <slot />
  </div>
</template>

<style scoped>
.tl {
  --chat-sans: -apple-system, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 22px;
  font-family: var(--chat-sans);
  word-break: normal;
}
.tl-fold {
  margin: 0 0 2px 2px; font-size: 12px; color: var(--t3);
  font-family: var(--font-mono);
}

/* —— 消息骨架 —— */
.msg { display: flex; min-width: 0; }
.msg.user { justify-content: flex-end; }
.msg.assistant { gap: 11px; align-items: flex-start; }
.avatar {
  flex-shrink: 0; width: 26px; height: 26px; margin-top: 1px;
  display: grid; place-items: center;
  border: 1px solid var(--line-strong); border-radius: 8px;
  background: var(--surface-2); color: var(--accent);
  font-family: var(--font-mono); font-size: 12px; font-weight: 700;
  user-select: none;
}
.msg-main { flex: 1; min-width: 0; }
.msg-meta {
  display: flex; align-items: center; gap: 8px;
  margin: 0 0 5px; font-size: 11.5px; color: var(--t3);
}
.msg-name { color: var(--t2); font-weight: 600; letter-spacing: 0.01em; }
.msg-state {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 1px 6px; border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--accent) 26%, transparent);
  color: var(--accent); font-size: 10.5px; line-height: 1.5;
}
.state-dot {
  width: 4px; height: 4px; border-radius: 50%;
  background: var(--accent); animation: state-pulse 1.2s ease-in-out infinite;
}

/* 用户气泡：右侧、低对比底板，不抢正文 */
.bubble {
  max-width: 78%; padding: 9px 13px;
  border: 1px solid var(--line); border-radius: 12px;
  background: var(--ink-1); color: var(--t1);
  font-size: 13.5px; line-height: 1.72;
  white-space: pre-wrap; word-break: break-word;
}

/* 光标只在流式时出现 */
.cursor {
  display: inline-block; margin-left: 2px; color: var(--accent);
  font-family: var(--font-mono); animation: tl-blink 1s steps(2) infinite;
}
@keyframes tl-blink { 50% { opacity: 0; } }

/* 占位：正在思考 */
.pending-row {
  display: flex; align-items: center; gap: 8px;
  padding: 4px 0; color: var(--t2); font-size: 13px;
}
.p-dots { display: inline-flex; gap: 3px; }
.p-dots i {
  width: 4px; height: 4px; border-radius: 50%;
  background: var(--accent); opacity: 0.35; animation: state-pulse 1.1s infinite;
}
.p-dots i:nth-child(2) { animation-delay: 0.15s; }
.p-dots i:nth-child(3) { animation-delay: 0.3s; }
@keyframes state-pulse {
  0%, 100% { opacity: 0.3; transform: scale(0.9); }
  50% { opacity: 1; transform: scale(1.1); }
}

/* 回复操作：悬停才浮出，不干扰阅读 */
.msg-acts {
  display: flex; align-items: center; gap: 4px; margin-top: 6px;
  opacity: 0; transition: opacity var(--dur) ease;
}
.msg.assistant:hover .msg-acts { opacity: 1; }
.act {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 7px; border-radius: var(--r-sm);
  border: 1px solid transparent; background: transparent;
  color: var(--t3); font-family: var(--chat-sans); font-size: 11.5px; cursor: pointer;
}
.act:hover { color: var(--t1); border-color: var(--line); background: var(--ink-1); }
.act.done { color: var(--c-ok); }

/* —— Markdown 正文（IDE 对话排版） —— */
.md {
  color: var(--t1); font-size: 13.5px; line-height: 1.76;
  word-break: break-word; overflow-wrap: anywhere;
}
.md :deep(p) { margin: 7px 0; }
.md :deep(p:first-child) { margin-top: 0; }
.md :deep(p:last-child) { margin-bottom: 0; }
.md :deep(h1), .md :deep(h2), .md :deep(h3), .md :deep(h4) {
  margin: 15px 0 7px; color: var(--t1); font-weight: 700; line-height: 1.4;
}
.md :deep(h1) { font-size: 17px; }
.md :deep(h2) { font-size: 15px; }
.md :deep(h3), .md :deep(h4) { font-size: 14px; }
.md :deep(ul), .md :deep(ol) { margin: 7px 0; padding-left: 21px; }
.md :deep(li) { margin: 3px 0; }
.md :deep(li::marker) { color: var(--t3); }
.md :deep(strong) { color: var(--t1); font-weight: 700; }
.md :deep(a) { color: var(--accent); text-decoration: none; }
.md :deep(a:hover) { text-decoration: underline; }
.md :deep(blockquote) {
  margin: 8px 0; padding: 2px 12px;
  border-left: 2px solid var(--line-strong); color: var(--t2);
}
.md :deep(hr) { margin: 14px 0; border: none; border-top: 1px solid var(--line); }
.md :deep(table) { border-collapse: collapse; margin: 10px 0; font-size: 12.5px; }
.md :deep(th), .md :deep(td) { padding: 5px 9px; border: 1px solid var(--line); }
.md :deep(th) { background: var(--ink-1); color: var(--t2); font-weight: 600; }

/* 行内代码：一眼区别于正文 */
.md :deep(code:not(.hljs)) {
  padding: 1.5px 5px; border-radius: 4px;
  border: 1px solid var(--line);
  background: var(--ink-1); color: var(--accent);
  font-family: var(--font-mono); font-size: 12px;
  word-break: break-all; max-width: 100%;
}

/* 代码卡片：顶部语言 + 复制，深色底 */
.md :deep(pre.code-card) {
  position: relative; margin: 10px 0; padding: 27px 13px 12px;
  border: 1px solid var(--line-strong); border-radius: 8px;
  background: #0b1017;
  overflow-x: auto; white-space: pre-wrap !important;
  word-break: break-all !important; max-width: 100%;
  color: var(--t1); font-family: var(--font-mono);
}
.md :deep(pre.code-card .code-lang) {
  position: absolute; top: 7px; left: 13px;
  font-size: 10.5px; letter-spacing: 0.06em; text-transform: uppercase;
  color: var(--t3); font-family: var(--font-mono);
}
.md :deep(pre.code-card .code-copy) {
  position: absolute; top: 5px; right: 7px;
  display: inline-grid; place-items: center;
  width: 24px; height: 24px; padding: 0;
  border: 1px solid transparent; border-radius: var(--r-sm);
  background: transparent; color: var(--t3); cursor: pointer;
  transition: color var(--dur), border-color var(--dur), background var(--dur);
}
.md :deep(pre.code-card:hover .code-copy) { color: var(--t2); border-color: var(--line); }
.md :deep(pre.code-card .code-copy:hover) { color: var(--t1); background: var(--ink-1); }
.md :deep(pre.code-card .code-copy.copied) {
  color: var(--c-ok);
  border-color: color-mix(in srgb, var(--c-ok) 42%, transparent);
}
.md :deep(pre.code-card code.hljs),
.md :deep(pre.code-card code) {
  background: transparent; padding: 0; border: none;
  font-size: 12.5px; line-height: 1.66;
  white-space: pre-wrap !important; word-break: break-all !important; max-width: 100%;
}
.md :deep(pre.code-card.is-live code) { color: #c7ffd8; }

/* highlight.js 配色：与平台青色强调色协调 */
.md :deep(.hljs-keyword), .md :deep(.hljs-built_in), .md :deep(.hljs-selector-tag) { color: var(--accent); }
.md :deep(.hljs-type), .md :deep(.hljs-class .hljs-title), .md :deep(.hljs-title.class_) { color: var(--accent); }
.md :deep(.hljs-string), .md :deep(.hljs-regexp) { color: #7ee787; }
.md :deep(.hljs-comment), .md :deep(.hljs-quote) { color: #8b949e; font-style: italic; }
.md :deep(.hljs-number), .md :deep(.hljs-literal) { color: #ffa657; }
.md :deep(.hljs-title), .md :deep(.hljs-function .hljs-title), .md :deep(.hljs-title.function_) { color: #d2a8ff; }
.md :deep(.hljs-attr), .md :deep(.hljs-attribute), .md :deep(.hljs-property) { color: var(--accent); }
.md :deep(.hljs-variable), .md :deep(.hljs-params) { color: #ffa198; }
.md :deep(.hljs-meta), .md :deep(.hljs-meta .hljs-keyword) { color: #8b949e; }

/* 本地路径胶囊：点击由父组件代理到预览 / 系统程序 */
.md :deep(.file-link) {
  display: inline-flex; align-items: baseline; gap: 3px;
  padding: 0 6px; margin: 0 2px; border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent); text-decoration: none; word-break: break-all;
  cursor: pointer;
}
.md :deep(.file-link:hover) {
  background: color-mix(in srgb, var(--accent) 24%, transparent);
  border-color: var(--accent);
}
.md :deep(.file-link .fl-ico) { font-size: 11px; }
.md :deep(.inline-file-preview) { display: block; margin: 8px 0; }
.md :deep(.inline-file-preview img) {
  display: block; max-width: 100%; max-height: 360px;
  border-radius: 8px; border: 1px solid var(--line-strong);
  cursor: zoom-in; object-fit: contain;
}

@media (prefers-reduced-motion: reduce) {
  .state-dot, .p-dots i, .cursor { animation: none; }
}
</style>
