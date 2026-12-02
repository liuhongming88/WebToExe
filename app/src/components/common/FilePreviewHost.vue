<script setup lang="ts">
// 全局文件预览宿主：图片 Lightbox + 文本/代码只读面板。
// 由 MainLayout 挂载一次，聊天流路径 / 输入胶囊 / 产物列表都通过 filePreview.show(path) 打开。
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import MarkdownIt from "markdown-it";
import { useFilePreviewStore } from "../../stores/filePreview";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";
import { fileName, isMarkdownPath } from "../../utils/fileKind";

const fp = useFilePreviewStore();
const toast = useToastStore();
const webchat = useWebchatStore();

/** Markdown 只读渲染：禁 HTML，避免预览本地 .md 时执行脚本 */
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });

const isMarkdown = computed(() => (fp.data ? isMarkdownPath(fp.data.path) : false));
const renderedMarkdown = computed(() => {
  if (!isMarkdown.value || !fp.data?.text) return "";
  try {
    return md.render(fp.data.text);
  } catch {
    return "";
  }
});

function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

async function openWithSystem() {
  const err = await fp.openWithSystem();
  if (err) toast.push(`打开失败：${err}`, 4000);
}

async function reveal() {
  const err = await fp.reveal();
  if (err) toast.push(`打开目录失败：${err}`, 4000);
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && fp.open) fp.close();
}

// 打开时隐藏右侧原生网页，避免盖住 HTML Lightbox（与其它弹窗一致）
watch(
  () => fp.open,
  (v) => {
    void webchat.setOverlay(v);
  },
);

onMounted(() => document.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => document.removeEventListener("keydown", onKeydown));
</script>

<template>
  <Teleport to="body">
    <div v-if="fp.open" class="fp-mask" @click.self="fp.close">
      <div class="fp-box" :class="{ image: fp.data?.kind === 'image' }" @click.stop>
        <div class="fp-head">
          <span class="fp-ico">{{ fp.data?.kind === "image" ? "🖼" : "📄" }}</span>
          <div class="fp-title">
            <div class="fp-name">{{ fp.data?.name || (fp.requestedPath ? fileName(fp.requestedPath) : "预览") }}</div>
            <div class="fp-path" :title="fp.data?.path || fp.requestedPath">{{ fp.data?.path || fp.requestedPath }}</div>
          </div>
          <span v-if="fp.data" class="fp-size">{{ fmtSize(fp.data.bytes) }}</span>
          <button class="fp-btn" title="用系统默认程序打开" @click="openWithSystem">↗ 系统打开</button>
          <button class="fp-btn" title="打开所在目录" @click="reveal">📂 所在目录</button>
          <button class="fp-close" title="关闭（Esc）" @click="fp.close">✕</button>
        </div>

        <div class="fp-body">
          <div v-if="fp.loading" class="fp-hint">⏳ 正在读取…</div>
          <div v-else-if="fp.error" class="fp-hint err">
            ⚠️ {{ fp.error }}
            <button class="fp-open" @click="openWithSystem">用系统默认程序打开</button>
          </div>

          <img
            v-else-if="fp.data?.kind === 'image' && fp.data.dataUrl"
            class="fp-img"
            :src="fp.data.dataUrl"
            :alt="fp.data?.name"
          />

          <template v-else-if="fp.data?.kind === 'text'">
            <div v-if="isMarkdown" class="fp-md" v-html="renderedMarkdown" />
            <pre v-else class="fp-text">{{ fp.data?.text }}</pre>
            <div v-if="fp.data?.truncated" class="fp-trunc">内容较大，仅显示前 256KB；完整内容请用系统程序打开。</div>
          </template>

          <div v-else-if="fp.data" class="fp-hint">
            这个文件不支持内联预览，已为你准备好系统打开入口。
            <button class="fp-open" @click="openWithSystem">用系统默认程序打开</button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.fp-mask {
  position: fixed; inset: 0; z-index: 1200;
  background: rgba(3, 6, 12, 0.78);
  backdrop-filter: blur(3px);
  display: flex; align-items: center; justify-content: center;
  padding: 28px;
}
.fp-box {
  width: min(920px, calc(92vw / var(--ui-scale, 1))); max-height: calc(88vh / var(--ui-scale, 1));
  display: flex; flex-direction: column;
  background: var(--bg-panel, #151a22);
  border: 1px solid var(--border-color, #2a3240);
  border-radius: 12px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
  overflow: hidden;
}
.fp-box.image { width: min(1180px, calc(94vw / var(--ui-scale, 1))); }
.fp-head {
  display: flex; align-items: center; gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-color, #2a3240);
  background: var(--bg-elevated, #1a2130);
  flex-shrink: 0;
}
.fp-ico { font-size: 15px; }
.fp-title { flex: 1; min-width: 0; }
.fp-name { font-size: 13px; font-weight: 700; color: var(--text-main, var(--t1)); }
.fp-path {
  font-size: var(--fs-12); color: var(--text-muted, var(--t2));
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left;
}
.fp-size { font-size: var(--fs-12); color: var(--text-muted, var(--t2)); flex-shrink: 0; }
.fp-btn, .fp-close {
  flex-shrink: 0; cursor: pointer; font-size: var(--fs-12);
  padding: 5px 9px; border-radius: 7px;
  border: 1px solid var(--border-color, #2a3240);
  background: var(--bg-panel, #151a22); color: var(--text-main, var(--t1));
}
.fp-btn:hover { border-color: var(--accent); color: var(--accent); }
.fp-close { width: 28px; padding: 5px 0; text-align: center; }
.fp-close:hover { border-color: var(--c-alert); color: var(--c-alert); }
.fp-body {
  flex: 1; min-height: 0; overflow: auto;
  display: flex; align-items: flex-start; justify-content: center;
  padding: 14px;
  background: #0b0f16;
}
.fp-box.image .fp-body { padding: 0; align-items: center; }
.fp-img {
  max-width: 100%; max-height: calc(78vh / var(--ui-scale, 1)); object-fit: contain;
  display: block; border-radius: 4px;
  background: #0b0f16;
}
.fp-text {
  margin: 0; width: 100%;
  font-family: "Cascadia Mono", Consolas, monospace;
  font-size: 12px; line-height: 1.65; color: var(--t1);
  white-space: pre-wrap; word-break: break-all;
}
.fp-md {
  width: 100%; font-size: 13px; line-height: 1.72; color: var(--t1);
}
.fp-md :deep(code) {
  background: #161b22; border-radius: 5px; padding: 1px 5px;
  font-family: "Cascadia Mono", Consolas, monospace; font-size: 12px;
}
.fp-md :deep(pre) {
  background: #161b22; border-radius: 8px; padding: 10px 12px; overflow-x: auto;
}
.fp-hint { color: var(--text-muted, var(--t2)); font-size: var(--fs-13); line-height: 1.8; padding: 22px; }
.fp-hint.err { color: var(--c-alert); }
.fp-open {
  display: block; margin-top: 10px; cursor: pointer;
  padding: 7px 14px; border-radius: 8px; border: 1px solid var(--accent);
  background: var(--accent); color: #fff; font-size: var(--fs-13);
}
.fp-open:hover { filter: brightness(1.08); }
.fp-trunc {
  position: sticky; bottom: 0; margin-top: 10px;
  padding: 8px 10px; border-radius: 8px;
  background: rgba(214, 162, 58, 0.12); color: #d6a23a; font-size: var(--fs-12);
}
</style>
