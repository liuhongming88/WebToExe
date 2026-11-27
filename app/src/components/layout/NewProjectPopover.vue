<!-- 新建项目面板：从左侧栏「新建项目」按钮向上展开（与扩展中心一致），
     彻底替代 window.prompt —— 原生 prompt 会弹在窗口中央，被原生 AI 网页（HWND）盖住看不见。 -->
<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from "vue";
import { api, errMsg, type ProjectMeta } from "../../api/invoke";
import { useProjectStore } from "../../stores/project";

const project = useProjectStore();

const props = defineProps<{
  visible: boolean;
  /** 锚点按钮元素（用来把面板对齐到按钮上方） */
  anchorEl?: HTMLElement | null;
}>();
const emit = defineEmits<{
  (e: "update:visible", v: boolean): void;
  (e: "created", meta: ProjectMeta): void;
}>();

type TemplateId = "cpp" | "python" | "html" | "blank";
const TEMPLATES: Array<{ id: TemplateId; icon: string; name: string; desc: string }> = [
  { id: "cpp", icon: "⚙️", name: "C++ 桌面程序", desc: "编译成 exe，性能最好" },
  { id: "python", icon: "🐍", name: "Python 工具", desc: "脚本 / 数据处理，打包即用" },
  { id: "html", icon: "🌐", name: "网页应用", desc: "H5 界面，最出效果" },
  { id: "blank", icon: "📁", name: "空白项目", desc: "只要目录骨架，从零开始" },
];

const name = ref("");
const template = ref<TemplateId>("cpp");
const busy = ref(false);
const errText = ref("");
/** 空名提交标记：输入框红框 + 抖动，提示必须先起名（按钮不再因空名禁用——
 *  禁用态点击零反馈，用户会误以为「创建不了项目」） */
const nameInvalid = ref(false);
const nameInput = ref<HTMLInputElement | null>(null);
const cardLeft = ref(0);
const cardBottom = ref(0);
const cardW = ref(320);

/** 读当前界面缩放（与 ProjectListPopover 同一口径）。window.innerHeight 不随 zoom 变化，
 *  getBoundingClientRect 的 width/height 随 zoom 放大，两者同属视觉/物理坐标系，
 *  差值先算好再整体除 scale 转布局，避免 fixed 定位被二次放大。 */
function uiScale(): number {
  const v = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--ui-scale"),
  );
  return Number.isFinite(v) && v > 0 ? v : 1;
}

/** 把面板对齐到锚点按钮上方：底边贴按钮上缘，左边缘与按钮对齐；
 *  宽度严格跟随按钮（= 左栏可视宽度），保证整个面板都落在左栏 HTML 带内，
 *  不会伸到原生 AI 网页（HWND）下方被盖住，也不用临时隐藏网页。
 *  与 ProjectListPopover 同一套定位口径：不再钳 200~340，避免面板比按钮宽、右偏。 */
function place() {
  const el = props.anchorEl;
  if (!el) return;
  const s = uiScale();
  const r = el.getBoundingClientRect();
  // 表单最小 200px 保底；按钮（左栏）≥240px 时严格跟随按钮宽度，绝不超出左栏。
  const W = Math.max(200, Math.round(r.width / s));
  cardW.value = W;
  cardLeft.value = Math.round(r.left / s);
  // 底边贴按钮上沿：视口物理高 - 按钮上沿(视觉) + 10 间隙，整体除 scale 转布局
  cardBottom.value = Math.max(8, Math.round((window.innerHeight - r.top + 10) / s));
}
function onResize() {
  if (props.visible) place();
}

watch(
  () => props.visible,
  async (v) => {
    if (!v) return;
    errText.value = "";
    busy.value = false;
    place();
    await nextTick();
    nameInput.value?.focus();
  },
);

watch(
  () => props.visible,
  (v) => {
    if (v) {
      window.addEventListener("resize", onResize);
      window.addEventListener("keydown", onKey);
    } else {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKey);
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  window.removeEventListener("resize", onResize);
  window.removeEventListener("keydown", onKey);
});

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && props.visible) close();
}

function close() {
  if (busy.value) return;
  emit("update:visible", false);
}

/** 打开已有目录作为当前构建目标：只切换 project.root，不生成任何骨架文件。
 *  与「创建项目」是两条不同的路：创建 = 生成新项目；打开 = 把已有目录设为构建目标。 */
async function openExisting() {
  if (busy.value) return;
  busy.value = true;
  errText.value = "";
  try {
    await project.pick();
    // 用户取消时 root 不变，面板保持打开，方便改选
    if (project.root) emit("update:visible", false);
  } catch (e) {
    errText.value = `打开目录失败：${errMsg(e)}`;
  } finally {
    busy.value = false;
  }
}

async function submit() {
  if (busy.value) return;
  const title = name.value.trim();
  if (!title) {
    nameInvalid.value = true;
    errText.value = "请先给项目起个名字";
    nameInput.value?.focus();
    return;
  }
  busy.value = true;
  errText.value = "";
  try {
    const meta = await api.createRaeProject(title, undefined, template.value);
    name.value = "";
    emit("created", meta);
    emit("update:visible", false);
  } catch (e) {
    errText.value = `创建失败：${errMsg(e)}`;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="np-mask" @click.self="close">
      <div
        class="np-card"
        :style="{ left: cardLeft + 'px', bottom: cardBottom + 'px', width: cardW + 'px' }"
        @click.stop
      >
        <div class="np-head">
          <div class="np-title">
            <span class="np-dot"></span>
            新建项目
          </div>
          <button class="np-close" title="关闭（Esc）" @click="close">✕</button>
        </div>
        <p class="np-sub">起个名字、选个起点，创建后主脑会把代码写到这个项目目录里</p>

        <!-- 分支二：打开已有目录（只切构建目标，不生成任何骨架） -->
        <button
          class="np-open-existing"
          :disabled="busy"
          title="把一个已有目录设为当前构建目标；不会生成骨架、不会清空原文件"
          @click="openExisting"
        >
          📂 打开已有目录（作为当前构建目标）
        </button>
        <p class="np-open-tip">已有项目想直接接着编译？点上面这个；下面的「创建项目」才会新建目录并生成骨架。</p>

        <label class="np-field">
          <span class="np-label">项目名称</span>
          <input
            ref="nameInput"
            v-model="name"
            class="np-input"
            :class="{ 'np-input-invalid': nameInvalid }"
            placeholder="例如：贪吃蛇 / 我的小工具"
            maxlength="40"
            spellcheck="false"
            @input="nameInvalid = false"
            @keyup.enter="submit"
          />
        </label>

        <div class="np-label">起点模板</div>
        <div class="np-tpl">
          <button
            v-for="t in TEMPLATES"
            :key="t.id"
            class="np-tpl-item"
            :class="{ active: template === t.id }"
            :title="t.desc"
            @click="template = t.id"
          >
            <span class="np-tpl-icon">{{ t.icon }}</span>
            <span class="np-tpl-main">
              <b>{{ t.name }}</b>
              <span>{{ t.desc }}</span>
            </span>
            <span class="np-tpl-check">{{ template === t.id ? "✓" : "" }}</span>
          </button>
        </div>

        <div v-if="errText" class="np-err">{{ errText }}</div>

        <div class="np-foot">
          <span class="np-foot-tip">目录自动生成英文名，中文标题只做展示</span>
          <div class="np-foot-btns">
            <button class="np-cancel" @click="close">取消</button>
            <button class="np-ok" :disabled="busy" @click="submit">
              <span v-if="busy" class="np-spin"></span>
              {{ busy ? "创建中…" : "创建项目" }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.np-mask {
  position: fixed;
  inset: 0;
  z-index: 2400;
  /* 透明遮罩：只负责点空白处关闭，不给整页压暗（面板本身很小） */
  background: transparent;
}
.np-card {
  position: fixed;
  /* 宽度由 place() 按左栏宽度内联设置（不超出左栏，避免被原生网页盖住） */
  max-height: calc(72vh / var(--ui-scale, 1));
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px 12px;
  background: var(--bg-panel);
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  border-radius: 12px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55), 0 0 0 1px color-mix(in srgb, var(--accent) 12%, transparent) inset;
  color: var(--text-main);
  animation: np-in 0.16s ease;
}
@keyframes np-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}
.np-head { display: flex; align-items: center; gap: 8px; }
.np-title {
  display: flex; align-items: center; gap: 7px;
  font-size: 14px; font-weight: 700; color: var(--text-main);
}
.np-dot {
  width: 7px; height: 7px; border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent);
}
.np-close {
  margin-left: auto; width: 24px; height: 24px; flex-shrink: 0;
  border: 1px solid var(--border-color); border-radius: 6px;
  background: transparent; color: var(--text-muted); cursor: pointer; font-size: var(--fs-12);
  transition: color 0.15s, border-color 0.15s;
}
.np-close:hover { color: var(--text-main); border-color: var(--accent); }
.np-sub { margin: 0 0 2px; font-size: var(--fs-12); line-height: 1.6; color: var(--text-muted); }
/* 打开已有目录：与「创建项目」并列的第二条路，视觉上弱化为次要入口 */
.np-open-existing {
  width: 100%; padding: 7px 10px; border-radius: 8px;
  border: 1px dashed var(--border-color);
  background: transparent; color: var(--text-main);
  font-family: inherit; font-size: 12px; text-align: left; cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.np-open-existing:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.np-open-existing:disabled { opacity: 0.55; cursor: default; }
.np-open-tip { margin: -2px 0 2px; font-size: var(--fs-12); line-height: 1.55; color: var(--text-muted); }
.np-field { display: flex; flex-direction: column; gap: 5px; }
.np-label { font-size: var(--fs-12); color: var(--text-muted); }
.np-input {
  width: 100%; box-sizing: border-box;
  padding: 8px 10px; border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--bg-base); color: var(--text-main);
  font-size: 13px; outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.np-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 16%, transparent);
}
.np-input-invalid {
  border-color: var(--c-alert);
  box-shadow: 0 0 0 3px rgba(248, 113, 113, 0.15);
  animation: np-shake 0.28s ease;
}
@keyframes np-shake {
  0%, 100% { transform: translateX(0); }
  25% { transform: translateX(-4px); }
  75% { transform: translateX(4px); }
}
.np-tpl { display: flex; flex-direction: column; gap: 5px; }
.np-tpl-item {
  display: flex; align-items: center; gap: 9px;
  width: 100%; box-sizing: border-box; text-align: left;
  padding: 7px 10px;
  border: 1px dashed var(--border-color); border-radius: 8px;
  background: transparent; color: var(--text-main); cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.np-tpl-item:hover { border-color: var(--accent); }
.np-tpl-item.active {
  border-style: solid;
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}
.np-tpl-icon { font-size: 15px; flex-shrink: 0; }
.np-tpl-main { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.np-tpl-main b { font-size: var(--fs-13); font-weight: 600; }
.np-tpl-main span { font-size: var(--fs-12); color: var(--text-muted); }
.np-tpl-check { margin-left: auto; font-size: 12px; color: var(--accent); }
.np-err { font-size: var(--fs-12); color: var(--c-alert); line-height: 1.5; }
.np-foot { display: flex; flex-direction: column; gap: 8px; margin-top: 4px; }
.np-foot-tip { font-size: var(--fs-12); line-height: 1.4; color: var(--text-muted); opacity: 0.85; }
.np-foot-btns { display: flex; justify-content: flex-end; gap: 8px; }
.np-cancel {
  flex-shrink: 0; padding: 6px 12px; font-size: 12px; cursor: pointer;
  border: 1px solid var(--border-color); border-radius: 7px;
  background: transparent; color: var(--text-muted);
}
.np-cancel:hover { color: var(--text-main); border-color: var(--accent); }
.np-ok {
  flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 14px; font-size: 12px; font-weight: 600; cursor: pointer;
  border: 1px solid var(--accent); border-radius: 7px;
  background: var(--accent); color: #fff;
}
.np-ok:disabled { opacity: 0.55; cursor: not-allowed; }
.np-spin {
  width: 11px; height: 11px; border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.45); border-top-color: #fff;
  animation: np-spin 0.8s linear infinite;
}
@keyframes np-spin { to { transform: rotate(360deg); } }
</style>
