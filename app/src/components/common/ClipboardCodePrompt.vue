<template>
  <!-- 剪贴板代码确认条：检测到代码后停在底部，由用户决定「编不编」，绝不自动冲掉源码 -->
  <div v-if="clip.pending" class="ccp-mask">
    <div class="ccp">
      <div class="ccp-ico" aria-hidden="true">📋</div>
      <div class="ccp-main">
        <div class="ccp-title">检测到剪贴板里的代码</div>
        <div class="ccp-meta">
          {{ clip.pending.lines }} 行 · {{ clip.pending.chars }} 字 · 判为 {{ langLabel(clip.pending.lang) }}
          <span v-if="clip.pending.lang === 'html'" class="ccp-note">（会按网页源码直接打包 exe）</span>
        </div>
        <pre class="ccp-peek">{{ peek(clip.pending.code) }}</pre>
      </div>
      <div class="ccp-actions">
        <button class="ccp-btn primary" @click="compile">编译这段</button>
        <button class="ccp-btn" @click="injectOnly">只看不编</button>
        <button class="ccp-btn ghost" @click="clip.dismiss()">忽略</button>
        <label class="ccp-always">
          <input type="checkbox" :checked="clip.alwaysCompile" @change="toggleAlways" />
          总是编译
        </label>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { watch } from "vue";
import { useClipCodeStore } from "../../stores/clipCode";

const clip = useClipCodeStore();

function langLabel(l: string): string {
  switch (l) {
    case "python":
      return "Python";
    case "html":
      return "网页 H5";
    case "js":
      return "JavaScript";
    default:
      return "C/C++";
  }
}
function peek(code: string): string {
  const lines = code.split("\n").slice(0, 4).join("\n");
  return lines.length > 320 ? `${lines.slice(0, 320)}\n…` : lines;
}
function toggleAlways(e: Event) {
  clip.setAlways((e.target as HTMLInputElement).checked);
}
function injectOnly() {
  void clip.injectOnly();
}
function compile() {
  void clip.injectAndCompile();
}

/** 「总是编译」记忆命中时直接走编译，不再每次弹条打扰 */
watch(
  () => clip.pending?.ts,
  (ts) => {
    if (!ts) return;
    if (clip.alwaysCompile) void clip.injectAndCompile();
  },
);
</script>

<style scoped>
.ccp-mask {
  /* 贴在代码预览面板底部（absolute 相对 .panel），不用 fixed：
     全局 CSS zoom 下 fixed 子元素会被重复缩放，卡片内容错位、按钮跑到卡片外 */
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 8px;
  display: flex;
  justify-content: center;
  z-index: 30;
  pointer-events: none;
}
.ccp {
  pointer-events: auto;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: flex-start;
  width: 100%;
  max-height: 46vh;
  overflow: auto;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: 12px;
  background: #1b1f27;
  border: 1px solid rgba(91, 157, 255, 0.5);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.6);
}
.ccp-ico {
  font-size: 20px;
  line-height: 1.2;
}
.ccp-main {
  flex: 1 1 100%;
  min-width: 0;
}
.ccp-title {
  font-size: var(--fs-13);
  font-weight: 600;
  color: #dde5f2;
}
.ccp-meta {
  margin-top: 2px;
  font-size: var(--fs-12);
  color: #8b93a3;
}
.ccp-note {
  color: #79a7e8;
}
.ccp-peek {
  margin: 6px 0 0;
  padding: 6px 8px;
  max-height: 72px;
  overflow: hidden;
  font-family: ui-monospace, Consolas, monospace;
  font-size: var(--fs-12);
  line-height: 1.45;
  color: #a9b4c6;
  background: rgba(0, 0, 0, 0.32);
  border-radius: 6px;
  white-space: pre;
}
.ccp-actions {
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;
  flex: 1 1 100%;
  gap: 6px;
  align-items: center;
  justify-content: flex-end;
}
.ccp-btn {
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.06);
  color: #d5dbe6;
  font-size: var(--fs-12);
  cursor: pointer;
}
.ccp-btn:hover {
  background: rgba(255, 255, 255, 0.12);
}
.ccp-btn.primary {
  border-color: rgba(91, 157, 255, 0.7);
  background: rgba(91, 157, 255, 0.22);
  color: #eaf2ff;
}
.ccp-btn.primary:hover {
  background: rgba(91, 157, 255, 0.34);
}
.ccp-btn.ghost {
  border-color: transparent;
  background: transparent;
  color: #7d8798;
}
.ccp-always {
  display: flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  font-size: var(--fs-12);
  color: #7d8798;
  cursor: pointer;
}
</style>
