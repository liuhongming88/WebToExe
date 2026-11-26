<script setup lang="ts">
/**
 * 开发者终端的「时间脊柱」（深空指挥舱）。
 *
 * 用户 2026-11-26 拍板：去掉左侧圆圈与贯穿竖线（视觉噪音），只保留干净的内容流。
 * 三色语义：系统消息白 / 代码绿 / 思考蓝，全部同一底色，不做板块包裹。
 *
 * 这里只负责「把行画出来」。滚动容器、点击代理（点文件胶囊预览）、自动滚底
 * 都留在父组件 DevTerminal 的 .dev-out 上，逻辑一行没动。
 */
import { computed, ref } from "vue";
import ThinkingBubble from "./ThinkingBubble.vue";
import { chunkFileName, streamChunks } from "../../utils/devStream";
import { isImagePath, isTextPath } from "../../utils/fileKind";

export interface TimelineLine {
  id: number;
  kind: string;
  text?: string;
}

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

/** 用户输入行去掉旧的「> 」前缀，改由 💬 图标承担语义 */
function reqText(text: string): string {
  return String(text ?? "").replace(/^>\s*/, "");
}

/** 最靠后的「活」节点：正在往外冒的正文或思考 */
const liveIdx = computed(() => {
  for (let i = props.lines.length - 1; i >= 0; i--) {
    const k = props.lines[i].kind;
    if (k === "stream" || k === "reason") return i;
  }
  return -1;
});

/** 运行中被折叠、但用户手动点开的行：任务结束后自动失效（全部展开） */
const manualOpen = ref<Set<number>>(new Set());
function isNow(i: number): boolean {
  return props.busy && i === liveIdx.value;
}
function isPast(i: number): boolean {
  if (!props.busy || i >= liveIdx.value) return false;
  const l = props.lines[i];
  return l.kind === "stream" && !manualOpen.value.has(l.id);
}
function unfold(e: MouseEvent, id: number) {
  // 点在文件胶囊上：交给父组件的点击代理去开预览，不要只展开不打开
  if ((e.target as HTMLElement | null)?.closest(".file-link")) return;
  const next = new Set(manualOpen.value);
  next.add(id);
  manualOpen.value = next;
}
</script>

<template>
  <div class="tl">
    <div v-if="hiddenCount > 0" class="tl-fold">
      …（前 {{ hiddenCount }} 行已折叠，仅显示末尾 {{ tailLimit }} 行）
    </div>

    <div
      v-for="(l, i) in lines"
      :key="l.id"
      class="tl-node"
      :class="[l.kind, { now: isNow(i), past: isPast(i) }]"
    >
      <div class="tl-body">
        <!-- 流式正文：纯文本渲染，代码段 / 路径胶囊在块内区分 -->
        <div
          v-if="l.kind === 'stream'"
          class="stream-plain"
          :title="isPast(i) ? '点击展开这段' : undefined"
          @click="isPast(i) && unfold($event, l.id)"
        >
          <template v-for="(c, ci) in streamChunks(l.text ?? '')" :key="ci">
            <span v-if="c.kind === 'code'" class="stream-code">{{ c.v }}</span>
            <a
              v-else-if="c.kind === 'path'"
              class="file-link"
              href="#"
              :data-file-path="c.v"
              :title="`点击预览：${c.v}`"
            ><span class="fl-ico">{{ isImagePath(c.v) ? "🖼" : isTextPath(c.v) ? "📄" : "📦" }}</span>{{ chunkFileName(c.v) }}</a>
            <span v-else>{{ c.v }}</span>
          </template>
        </div>

        <!-- 思考链：折成一条，点开才看 -->
        <ThinkingBubble
          v-else-if="l.kind === 'reason'"
          :open="expandedReasons.has(l.id)"
          :chars="(l.text ?? '').length"
          @toggle="emit('toggle-reason', l.id)"
        >{{ l.text }}</ThinkingBubble>

        <!-- 用户输入：💬 图标 + 白字，不套胶囊底色 -->
        <div v-else-if="l.kind === 'req'" class="ln req">
          <span class="req-ico" aria-hidden="true">💬</span>{{ reqText(l.text ?? "") }}
        </div>

        <div v-else class="ln" :class="l.kind">{{ l.text }}</div>
      </div>
    </div>

    <span v-if="busy" class="cursor" aria-hidden="true">▍</span>

    <!-- 尾部插槽：父组件把「主脑提问面板」等放在脊柱末尾 -->
    <slot />
  </div>
</template>

<style scoped>
/* 无脊柱线、无圆圈：内容直接左对齐，干净 */
.tl { position: relative; }
.tl-fold {
  margin: 0 0 8px 2px; font-size: 12px; color: var(--t3);
  font-family: var(--font-mono);
}
.tl-node {
  position: relative;
  padding: 5px 0;
  border-radius: var(--r-sm);
}

.tl-body { min-width: 0; }

.ln {
  display: block; white-space: pre-wrap; word-break: break-all; max-width: 100%;
  font-family: var(--font-mono); font-size: 13px; line-height: 1.65; padding: 2px 0;
}
/* 系统消息：白（统一底色，不用灰底胶囊） */
.ln.sys { font-size: 12px; color: var(--t1); }
/* 用户输入：💬 图标 + 白字，与 AI 正文同底色 */
.ln.req {
  display: block; max-width: 100%;
  color: var(--t1); font-weight: 500;
}
.req-ico { margin-right: 6px; font-style: normal; }
.ln.ok { color: var(--t2); }
.ln.warn { color: var(--c-gold); }
.ln.err { color: var(--c-alert); }
.cursor { display: inline-block; margin-left: 2px; color: var(--c-glow); animation: tl-blink 1s steps(2) infinite; }
@keyframes tl-blink { 50% { opacity: 0; } }

.stream-plain {
  color: var(--t1); font-size: 13px; line-height: 1.65;
  white-space: pre-wrap; word-break: break-all;
  font-family: var(--font-mono);
  padding: 1px 0;
  transition: color var(--dur) ease;
}
/* 代码段：终端绿（沿用已被认可的终端观感），与系统白、思考蓝三分 */
.stream-code { color: #7ee787; }
/* 运行中被折叠的旧正文：压成一行、变淡；点一下展开 */
.stream-plain.past {
  color: var(--t3); cursor: pointer;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1;
  overflow: hidden;
}
.stream-plain.past:hover { color: var(--t2); }
.file-link {
  display: inline-flex; align-items: baseline; gap: 3px;
  padding: 0 6px; margin: 0 2px; border-radius: var(--r-sm);
  border: 1px solid var(--line-strong);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--c-glow); text-decoration: none; word-break: break-all;
}
.file-link:hover { background: color-mix(in srgb, var(--accent) 22%, transparent); }
.fl-ico { font-style: normal; }
</style>
