<script setup lang="ts">
/**
 * 开发者终端的「时间脊柱」（深空指挥舱）。
 *
 * 左侧一条竖线贯穿始终，每一行内容是脊柱上的一个节点：
 *   - 运行中：当前节点发光，之前的正文折成一行（点一下可展开）——屏幕上永远只有一个焦点；
 *   - 运行结束：所有节点恢复正常，内容全部展开，方便回头读；
 *   - 思考（reason）节点永远是金色空心环，内容由 ThinkingBubble 折叠。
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
      <span class="tl-dot" aria-hidden="true"></span>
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

        <div v-else class="ln" :class="l.kind">{{ l.text }}</div>
      </div>
    </div>

    <span v-if="busy" class="cursor" aria-hidden="true">▍</span>

    <!-- 尾部插槽：父组件把「主脑提问面板」等放在脊柱末尾 -->
    <slot />
  </div>
</template>

<style scoped>
/* 脊柱：一条竖线贯穿，节点挂在左侧 16px 的轨道上 */
.tl { position: relative; padding-left: 2px; }
.tl::before {
  content: ""; position: absolute; left: 9px; top: 10px; bottom: 8px; width: 1px;
  background: var(--line);
}
.tl-fold {
  margin: 0 0 8px 26px; font-size: 12px; color: var(--t3);
  font-family: var(--font-mono);
}
.tl-node {
  position: relative;
  display: grid; grid-template-columns: 20px 1fr; column-gap: 10px;
  padding: 5px 0;
  border-radius: var(--r-sm);
}
.tl-dot { position: relative; display: grid; place-items: center; width: 20px; }
.tl-dot::after {
  content: ""; width: 8px; height: 8px; border-radius: 50%;
  background: var(--surface-1); border: 1.5px solid var(--t3);
  transition: background var(--dur) ease, border-color var(--dur) ease, box-shadow var(--dur) ease;
}
/* 节点语义：用户输入＝实心白 / 思考＝金色空心环 / 正文＝实心 / 系统与旧正文＝小而淡 / 报错＝警报红 */
.tl-node.req .tl-dot::after { background: var(--t1); border-color: var(--t1); }
.tl-node.reason .tl-dot::after { border-color: var(--c-gold); background: transparent; }
.tl-node.stream .tl-dot::after { background: var(--t3); border-color: var(--t3); }
.tl-node.ok .tl-dot::after { background: var(--t3); border-color: var(--t3); }
.tl-node.warn .tl-dot::after { border-color: var(--c-gold); }
.tl-node.err .tl-dot::after { background: var(--c-alert); border-color: var(--c-alert); }
.tl-node.past .tl-dot::after { width: 6px; height: 6px; background: var(--t3); border-color: transparent; opacity: 0.7; }
/* 当前节点：发光蓝 + 呼吸——全终端只有这一个地方在发光 */
.tl-node.now .tl-dot::after {
  width: 10px; height: 10px;
  background: var(--c-glow); border-color: var(--c-glow);
  box-shadow: var(--glow-md);
  animation: tl-pulse 1.6s ease-in-out infinite;
}
@keyframes tl-pulse { 50% { box-shadow: 0 0 6px color-mix(in srgb, var(--accent) 45%, transparent); } }

.tl-body { min-width: 0; }

.ln {
  display: block; white-space: pre-wrap; word-break: break-all; max-width: 100%;
  font-family: var(--font-mono); font-size: 13px; line-height: 1.65; padding: 2px 0;
}
.ln.sys { font-size: 12px; color: var(--t3); }
/* 用户输入：靠右的一枚浅底胶囊，一眼分清「我说的」和「AI 说的」 */
.ln.req {
  display: inline-block; max-width: 92%; padding: 6px 12px;
  background: var(--ink-1); border: 1px solid var(--line); border-radius: var(--r-sm);
  color: var(--t1); font-weight: 500;
}
.ln.ok { color: var(--t2); }
.ln.warn { color: var(--c-gold); }
.ln.err { color: var(--c-alert); }
.cursor { display: inline-block; margin-left: 30px; color: var(--c-glow); animation: tl-blink 1s steps(2) infinite; }
@keyframes tl-blink { 50% { opacity: 0; } }

.stream-plain {
  color: var(--t1); font-size: 13px; line-height: 1.65;
  white-space: pre-wrap; word-break: break-all;
  font-family: var(--font-mono);
  padding: 1px 0;
  transition: color var(--dur) ease;
}
/* 代码段：终端绿（沿用已被认可的终端观感），与四核心色之外的唯一例外 */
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
