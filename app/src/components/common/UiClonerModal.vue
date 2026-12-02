<script setup lang="ts">
// 🎨 UI Cloner 弹窗：传截图 / 贴网址 → 提取设计令牌 → 一键复刻生成。
// 成功时把令牌写入 designTokens（后续生成强约束注入），并 emit("generated", prompt)
// 让宿主把指令填入主脑输入框并发送。
import { computed, ref } from "vue";
import { api, errMsg, type UiStyleOutcome } from "../../api/invoke";
import { setCloneTokens } from "../../stores/designTokens";

const emit = defineEmits<{
  close: [];
  generated: [prompt: string];
}>();

/** 提取模式：截图 / 网址 */
const mode = ref<"image" | "url">("image");
/** 已选截图绝对路径 */
const imagePath = ref("");
const imageName = ref("");
/** 参考网址 */
const url = ref("");
const loading = ref(false);
const error = ref("");
/** 提取成功结果 */
const outcome = ref<UiStyleOutcome | null>(null);
/** 需求描述（自动拼进复刻指令） */
const desc = ref("");

const hasTokens = computed(() => outcome.value?.ok === true && !!outcome.value.tokens);

function pickImage() {
  void api.pickImage().then((p) => {
    if (!p) return;
    imagePath.value = p;
    imageName.value = p.split(/[\\/]/).pop() || p;
    outcome.value = null;
    error.value = "";
  });
}

async function runExtract() {
  error.value = "";
  loading.value = true;
  try {
    if (mode.value === "image") {
      if (!imagePath.value) {
        error.value = "请先选择一张界面截图";
        return;
      }
      outcome.value = await api.analyzeUiStyle(imagePath.value, null);
    } else {
      const u = url.value.trim();
      if (!/^https?:\/\//i.test(u)) {
        error.value = "网址必须以 http:// 或 https:// 开头";
        return;
      }
      outcome.value = await api.analyzeUiStyle(null, u);
    }
    if (outcome.value && !outcome.value.ok) {
      error.value = outcome.value.message;
      outcome.value = null;
    }
  } catch (e) {
    error.value = errMsg(e);
    outcome.value = null;
  } finally {
    loading.value = false;
  }
}

function oneKeyGenerate() {
  if (!outcome.value?.tokens) return;
  const t = outcome.value.tokens;
  // 写入 designTokens：后续所有代码生成携带「UI 设计规范 · 强制」注入块
  setCloneTokens(t, outcome.value.source);
  const d = desc.value.trim();
  const prompt = `按这个 UI 风格做一个${d ? `：${d}` : "网页界面（主色调 " + t.primaryColor + "，圆角 " + t.borderRadius + "）"}`;
  emit("generated", prompt);
  emit("close");
}

function close() {
  emit("close");
}

/** 色块预览：主色 / 背景 / 文字 */
const swatches = computed(() => {
  const t = outcome.value?.tokens;
  if (!t) return [];
  return [
    { label: "主色", value: t.primaryColor },
    { label: "背景", value: t.bgColor },
    { label: "文字", value: t.textColor },
  ];
});
</script>

<template>
  <Teleport to="body">
    <div class="cloner-overlay" @click.self="close">
      <div class="cloner-card" role="dialog" aria-modal="true" aria-label="复刻优秀 UI">
        <header class="cloner-head">
          <span class="cloner-title">🎨 复刻优秀 UI</span>
          <button class="cloner-x" title="关闭" aria-label="关闭" @click="close">✕</button>
        </header>

        <!-- 模式切换 -->
        <div class="cloner-tabs">
          <button
            class="cloner-tab"
            :class="{ on: mode === 'image' }"
            @click="mode = 'image'; outcome = null; error = ''"
          >
            🖼 传截图
          </button>
          <button
            class="cloner-tab"
            :class="{ on: mode === 'url' }"
            @click="mode = 'url'; outcome = null; error = ''"
          >
            🌐 贴网址
          </button>
        </div>

        <!-- 截图模式 -->
        <div v-if="mode === 'image'" class="cloner-body">
          <button class="cloner-pick" @click="pickImage">
            {{ imageName ? `已选择：${imageName}` : "📁 选择界面截图…" }}
          </button>
          <p v-if="imagePath" class="cloner-path">{{ imagePath }}</p>
          <p class="cloner-hint">上传一张界面截图，视觉模型提取主色调 / 圆角 / 字体（需主脑已接入视觉模型）。</p>
        </div>

        <!-- 网址模式 -->
        <div v-else class="cloner-body">
          <input
            v-model="url"
            class="cloner-url"
            placeholder="https://example.com 或 https://.../zh"
            @keydown.enter="runExtract"
          />
          <p class="cloner-hint">直接抓取网站 HTML/CSS，正则提取 --primary-color / --border-radius 等设计变量（无需视觉模型）。</p>
        </div>

        <!-- 提取按钮 -->
        <button class="cloner-run" :disabled="loading" @click="runExtract">
          {{ loading ? "⏳ 提取中…" : "🔍 提取风格" }}
        </button>

        <p v-if="error" class="cloner-error">{{ error }}</p>

        <!-- 提取结果 -->
        <div v-if="hasTokens" class="cloner-result">
          <div class="cloner-swatches">
            <div v-for="s in swatches" :key="s.label" class="cloner-swatch">
              <span class="cloner-dot" :style="{ background: s.value }"></span>
              <span class="cloner-swatch-label">{{ s.label }} {{ s.value }}</span>
            </div>
          </div>
          <p class="cloner-summary">{{ outcome?.tokens?.summary }}</p>
          <p class="cloner-source">来源：{{ outcome?.source }}</p>
          <textarea
            v-model="desc"
            class="cloner-desc"
            rows="2"
            placeholder="你想做什么？如：一个数据看板 / 登录页 / 个人主页"
          ></textarea>
        </div>

        <footer class="cloner-foot">
          <button class="cloner-cancel" @click="close">取消</button>
          <button class="cloner-go" :disabled="!hasTokens" @click="oneKeyGenerate">
            🚀 一键复刻生成
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.cloner-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(8, 12, 22, 0.62);
  display: flex;
  align-items: center;
  justify-content: center;
  backdrop-filter: blur(2px);
}
.cloner-card {
  width: min(460px, calc(92vw / var(--ui-scale, 1)));
  background: #171b26;
  border: 1px solid rgba(120, 150, 210, 0.28);
  border-radius: 16px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.5);
  padding: 18px 20px;
  color: #e8ecf5;
}
.cloner-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}
.cloner-title {
  font-size: 16px;
  font-weight: 700;
}
.cloner-x {
  background: none;
  border: none;
  color: var(--t2);
  font-size: 16px;
  cursor: pointer;
}
.cloner-x:hover {
  color: #fff;
}
.cloner-tabs {
  display: flex;
  gap: 8px;
  margin-bottom: 14px;
}
.cloner-tab {
  flex: 1;
  padding: 8px;
  border-radius: 10px;
  border: 1px solid rgba(120, 150, 210, 0.22);
  background: #1d2230;
  color: #aab3c7;
  cursor: pointer;
  font-size: 13px;
}
.cloner-tab.on {
  background: rgba(59, 130, 246, 0.18);
  border-color: rgba(59, 130, 246, 0.6);
  color: #7fb4ff;
}
.cloner-body {
  margin-bottom: 12px;
}
.cloner-pick {
  width: 100%;
  padding: 12px;
  border-radius: 10px;
  border: 1px dashed rgba(120, 150, 210, 0.4);
  background: #1d2230;
  color: #c9d2e4;
  cursor: pointer;
  font-size: 13px;
}
.cloner-pick:hover {
  border-color: var(--accent);
  color: #7fb4ff;
}
.cloner-path {
  font-size: var(--fs-12);
  color: var(--t2);
  margin: 6px 0 0;
  word-break: break-all;
}
.cloner-url {
  width: 100%;
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid rgba(120, 150, 210, 0.28);
  background: #10141f;
  color: #e8ecf5;
  font-size: 13px;
  outline: none;
  box-sizing: border-box;
}
.cloner-url:focus {
  border-color: var(--accent);
}
.cloner-hint {
  font-size: 12px;
  color: var(--t2);
  margin: 8px 0 0;
  line-height: 1.5;
}
.cloner-run {
  width: 100%;
  padding: 11px;
  border-radius: 10px;
  border: none;
  background: var(--accent);
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  margin-bottom: 10px;
}
.cloner-run:disabled {
  opacity: 0.55;
  cursor: default;
}
.cloner-error {
  color: #ff8a8a;
  font-size: 12px;
  margin: 0 0 10px;
}
.cloner-result {
  border-top: 1px solid rgba(120, 150, 210, 0.16);
  padding-top: 12px;
  margin-bottom: 10px;
}
.cloner-swatches {
  display: flex;
  gap: 14px;
  margin-bottom: 8px;
}
.cloner-swatch {
  display: flex;
  align-items: center;
  gap: 6px;
}
.cloner-dot {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  display: inline-block;
}
.cloner-swatch-label {
  font-size: 12px;
  color: #c9d2e4;
}
.cloner-summary {
  font-size: 12px;
  color: #aab3c7;
  margin: 0 0 4px;
}
.cloner-source {
  font-size: var(--fs-12);
  color: var(--t2);
  margin: 0 0 10px;
}
.cloner-desc {
  width: 100%;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid rgba(120, 150, 210, 0.28);
  background: #10141f;
  color: #e8ecf5;
  font-size: 13px;
  resize: vertical;
  outline: none;
  box-sizing: border-box;
}
.cloner-desc:focus {
  border-color: var(--accent);
}
.cloner-foot {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}
.cloner-cancel {
  padding: 9px 16px;
  border-radius: 10px;
  border: 1px solid rgba(120, 150, 210, 0.28);
  background: #1d2230;
  color: #aab3c7;
  cursor: pointer;
}
.cloner-go {
  padding: 9px 18px;
  border-radius: 10px;
  border: none;
  background: linear-gradient(135deg, var(--accent), #7c3aed);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
.cloner-go:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
