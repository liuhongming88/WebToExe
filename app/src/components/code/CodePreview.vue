<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
// Monaco 按需 + 懒加载：type-only 引入不进 bundle，真正的 monaco 代码在编辑器
// 首次挂载时才动态加载——把 3MB+ 的编辑器代码从首屏 chunk 里拆出去（vite 分包警告）。
// editor.api 自带 standalone 编辑器与全部内联样式，再补 Ctrl+F 查找与 C++/Python 高亮。
import type * as Monaco from "monaco-editor/editor/editor.api";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import { api, errMsg, type HistoryMeta } from "../../api/invoke";
import { useAgentStore } from "../../stores/agent";
import { useBuildStore } from "../../stores/build";
import { useDevmodeStore } from "../../stores/devmode";
import { useLogStore } from "../../stores/log";
import { useOrchestratorStore } from "../../stores/orchestrator";
import RequirementCard from "../workbench/RequirementCard.vue";
import KebabMenu from "./KebabMenu.vue";
import { usePreviewStore } from "../../stores/preview";
import { useProjectStore } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";
import { useThemeStore } from "../../stores/theme";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";

// Monaco worker：本应用只用 C++/Python 语法高亮，一个 editorWorker 即可
self.MonacoEnvironment = { getWorker: () => new editorWorker() };

/** monaco 运行时对象：loadMonaco() 完成后才有值；之前的一切调用都要判空 */
let monaco: typeof Monaco | null = null;
let monacoLoading: Promise<typeof Monaco> | null = null;
/** 懒加载 monaco（幂等）：editor.api + Ctrl+F 查找 + C++/Python 语法高亮 */
function loadMonaco(): Promise<typeof Monaco> {
  if (monaco) return Promise.resolve(monaco);
  if (!monacoLoading) {
    monacoLoading = Promise.all([
      import("monaco-editor/editor/editor.api"),
      import("monaco-editor/editor/contrib/find/browser/findController"),
      import("monaco-editor/languages/definitions/cpp/register"),
      import("monaco-editor/languages/definitions/python/register"),
    ]).then(([api]) => (monaco = api));
  }
  return monacoLoading;
}

const preview = usePreviewStore();
const project = useProjectStore();
const orchestrator = useOrchestratorStore();
const build = useBuildStore();
const dev = useDevmodeStore();
const agent = useAgentStore();
const log = useLogStore();
const skills = useSkillsStore();
const theme = useThemeStore();
const toast = useToastStore();
const webchat = useWebchatStore();

/** 「文件已更新」绿点：主脑 write_file/apply_patch 落盘后显示 3 秒 */
const fileUpdatedVisible = ref(false);
let fileUpdatedTimer: ReturnType<typeof setTimeout> | null = null;
watch(() => preview.fileUpdatedAt, (at) => {
  if (!at) return;
  fileUpdatedVisible.value = true;
  if (fileUpdatedTimer !== null) clearTimeout(fileUpdatedTimer);
  fileUpdatedTimer = setTimeout(() => {
    fileUpdatedVisible.value = false;
  }, 3000);
});

/** 应用图标选择中（PNG → 多尺寸 ICO） */
const pickingIcon = ref(false);

/** 选一张 PNG 作为应用图标：转多尺寸 ICO 写入项目 assets/，下次构建自动注入 exe（IDI_ICON1） */
async function pickIcon() {
  if (pickingIcon.value || build.busy) return;
  if (!project.root) {
    log.push("SYS", "请先选择项目目录，再设置应用图标", "warn");
    return;
  }
  pickingIcon.value = true;
  try {
    const r = await api.pickAppIcon(project.root);
    if (!r) return; // 用户取消
    if (r.ok && r.icoPath) {
      toast.push(
        `✅ 图标已更新（${r.sizes.length} 个尺寸，${(r.bytes / 1024).toFixed(1)} KB），下次编译自动注入`,
        4200,
      );
      log.push("SYS", `应用图标已写入 ${r.icoPath}，下次构建自动注入 exe（IDI_ICON1）`, "ok");
    } else {
      toast.push(`❌ ${r.error || "图标处理失败"}`, 4200);
    }
  } catch (e) {
    toast.push(`❌ ${errMsg(e)}`, 4200);
  } finally {
    pickingIcon.value = false;
  }
}

/** 右侧空状态文案：开发者模式走 API 终端，不涉及网页抓取 */
const emptyTitle = computed(() =>
  dev.enabled ? "等待 API 生成代码..." : project.root ? "等待代码生成" : "还没有项目目录",
);
const emptyDesc = computed(() =>
  dev.enabled
    ? "在中间的 API 终端发送需求，生成的代码会实时写入这里，并自动落盘编译。"
    : project.root
      ? "在中间网页里描述需求，平台抓到代码后会实时显示在这里，可直接编辑再保存编译。"
      : "点左栏「＋ 新建项目」选择目录；在中间网页向 AI 提问，生成的代码会实时出现在这里。",
);

/** 当前代码来源标签（最新版本）：网页抓取 / 手动复制的代码片段 / 手动编辑 / 回滚… */
const codeSourceLabel = computed(() => {
  const last = preview.versions[preview.versions.length - 1];
  return last?.label ?? "";
});
/** 手动复制通道进来的片段：顶部用醒目的橙色标识，提示需要人工确认后手动编译 */
const manualCopied = computed(() => codeSourceLabel.value.includes("手动复制"));
/** Monaco 主题跟随平台深浅色：深色用 vs-dark，浅色用 vs（白底），否则中栏永远是一块黑色 */
const monacoTheme = () => (theme.isDark ? "vs-dark" : "vs");

/** Diff 补丁新增行（trim 后比对）：命中的行做绿色高亮 */
const patchLines = computed(() => new Set((preview.patch?.addedLines ?? []).map((l) => l.trim())));

// ---------- Monaco 编辑器（中栏代码可编辑，💾 保存并构建 直接写盘编译） ----------
const editorEl = ref<HTMLDivElement | null>(null);
let editor: Monaco.editor.IStandaloneCodeEditor | null = null;
let decorations: Monaco.editor.IEditorDecorationsCollection | null = null;
const savingCode = ref(false);
/** 最近一次保存/编译失败的报错：用于展示错误条并提供「强制请求 AI 重写」入口 */
const lastSaveError = ref("");
/** 最近一次保存失败是否为 HTML 完整性校验拦截：决定是否展示【强制忽略校验并编译】逃生口 */
const htmlValidationBlocked = ref(false);
/** monaco 动态加载中：代码区先显示加载提示，避免短暂空白 */
const editorLoading = ref(true);

// ---------- Monaco 大文件防卡顿（>2000 行不全量渲染） ----------
// 超阈值时：降级为只读 + 截断显示前 N 行（不全量传 Monaco），可手动「加载全文」（仍只读）。
// 配合大文件优化选项（largeFileOptimizations / 超长行 tokenize 上限 / 关校验），
// 避免流式/大文件场景下 setValue 触发 Monaco 全量重排版导致 UI 卡死。
const LARGE_FILE_LINES = 2000;

/** 当前代码总行数 */
const lineCountOf = (code: string) => (code ? code.split("\n").length : 0);
const isLargeFile = computed(() => lineCountOf(preview.code) > LARGE_FILE_LINES);
/** 是否已加载全文：大文件默认只显示前 N 行，点「加载全文」后全量（仍只读防卡顿） */
const showFull = ref(false);
/** 大文件一律只读：防止编辑时 Monaco 做增量 diff/重排卡顿 */
const editorReadOnly = computed(() => isLargeFile.value);
/** 传给 Monaco 的值：大文件且未加载全文 → 截断到前 N 行（不全量传） */
function resolveEditorValue(): string {
  const code = preview.code;
  if (isLargeFile.value && !showFull.value) {
    return code.split("\n").slice(0, LARGE_FILE_LINES).join("\n");
  }
  return code;
}
/** 大文件手动加载全文：仍保持只读（性能优先），允许保存（getValue 已是全量） */
function loadFull() {
  // 幂等护栏：已加载全文时重复点击无效
  if (showFull.value) return;
  showFull.value = true;
  toast.push(`已加载全文（${lineCountOf(preview.code)} 行，只读模式，防止大文件编辑卡顿）`, 3200);
}
// 切换截断/全文：立即刷新编辑器值并同步只读与软换行（不经过防抖，用户显式操作）
watch(showFull, () => {
  if (!editor) return;
  editor.setValue(resolveEditorValue());
  syncDecorations();
  editor.updateOptions({
    readOnly: editorReadOnly.value,
    wordWrap: isLargeFile.value ? "off" : "on",
  });
});
// 大文件状态变化（如新代码涌入）：同步只读与软换行配置
watch(isLargeFile, () => {
  if (!editor) return;
  editor.updateOptions({
    readOnly: editorReadOnly.value,
    wordWrap: isLargeFile.value ? "off" : "on",
  });
});

function monacoLanguage(): string {
  if (skills.language === "python") return "python";
  if (skills.language === "html") return "html";
  return "cpp";
}

/** Diff 补丁绿色高亮：逐行比对 patch.addedLines */
function syncDecorations() {
  if (!editor || !decorations || !monaco) return;
  const model = editor.getModel();
  if (!model) return;
  const patched = patchLines.value;
  if (!patched.size) {
    decorations.clear();
    return;
  }
  const ranges: Monaco.editor.IModelDeltaDecoration[] = [];
  for (let i = 1; i <= model.getLineCount(); i++) {
    if (patched.has(model.getLineContent(i).trim())) {
      ranges.push({
        range: new monaco.Range(i, 1, i, 1),
        options: { isWholeLine: true, className: "monaco-patched-line" },
      });
    }
  }
  decorations.set(ranges);
}

/** 「手动确认抓取完毕」：网页 AI 已输出完毕但自动抓取判定卡在静默/完整性校验时，
 *  用户点击后强制把网页当前代码块抓回并回传编译（跳过大括号/完整性校验，绝不再死等）。
 *  直接调桥接 forceExtract('manual-confirm', true)，经 web-ai-code 事件回流到 agent.onCode。 */
const captureConfirming = ref(false);
async function confirmCaptureDone() {
  if (captureConfirming.value) return;
  if (!webchat.mounted) {
    toast.push("中间网页未挂载，请先打开工作台右栏的网页", 3600);
    return;
  }
  captureConfirming.value = true;
  try {
    await api.execWebviewScript(
      "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.forceExtract('manual-confirm', true);",
    );
    log.push("WEB", "已发送手动确认：强制抓取网页当前代码并回传（跳过完整性校验）", "ok");
  } catch (e) {
    log.push("SYS", `手动确认抓取失败：${errMsg(e)}`, "err");
  } finally {
    captureConfirming.value = false;
  }
}

/** 保存并构建：编辑器最新代码 → write_code 覆盖本地文件 → 立即本地编译（不走 AI） */
async function saveAndBuild() {
  if (!editor || savingCode.value || build.busy) return;
  // ⚠️ 刻意为之，勿删：大文件未加载全文时 getValue() 只返回截断内容（resolveEditorValue 前 N 行），
  // 直接保存会把截断代码写盘 → 必须拦下。加载全文（showFull=true）后 getValue() 返回完整内容，
  // 此拦截放行、模板保存按钮恢复可用——所以「加载全文后保存」是允许的，不是 bug。
  // 但大文件编辑器始终只读（editorReadOnly=isLargeFile），那是另一层刻意设计（防 Monaco 增量 diff/重排卡顿），
  // 与保存无关。别因为「getValue 完整却不让存/不让编辑」看着像矛盾，就顺手删掉这里的拦截或只读限制。
  if (isLargeFile.value && !showFull.value) {
    toast.push(`文件过大（${lineCountOf(preview.code)} 行），请先点「加载全文」再保存，避免截断写盘`, 4200);
    return;
  }
  const code = editor.getValue();
  if (!code.trim()) {
    log.push("SYS", "编辑器为空，没有可保存的代码", "warn");
    return;
  }
  // 全自动：没有项目目录就直接静默建一个，不再弹框或阻断保存
  if (!project.root) {
    const ok = await project.ensureAuto(agent.originalRequirement || "");
    if (!ok) {
      lastSaveError.value = "自动创建项目目录失败";
      log.push("SYS", "自动创建项目目录失败，请点左侧「切换项目」手动选择", "err");
      return;
    }
  }
  // 环境硬拦截：第三方图形库（OpenGL/GLUT、SDL、SFML…）不落盘、不编译，直接打回网页重写
  const forbiddenLib = agent.scanForbiddenEnv(code);
  if (forbiddenLib) {
    void agent.interceptForbiddenEnv(code, forbiddenLib);
    return;
  }
  const root = project.root;
  if (!root) {
    lastSaveError.value = "项目目录不可用";
    log.push("SYS", "项目目录不可用，请点左侧「切换项目」手动选择", "err");
    return;
  }
  savingCode.value = true;
  lastSaveError.value = "";
  htmlValidationBlocked.value = false;
  try {
    // 人工介入时先接管：避免自动托管的状态机挡住后续编译结果日志
    if (agent.auto) agent.pause();
    // 编辑器代码可能和挂载技能不一致（如技能残留 H5，实际是 C++）：
    // 先按内容嗅探校正技能，避免 write_code 拿 HTML 体检去拦截 C++。
    const adopted = await skills.adoptForCode(code);
    if (adopted) {
      log.push("SKILL", `代码内容与技能声明不一致，已自动切换为「${skills.currentTitle}」`, "warn");
    }
    // 物理绝缘：清掉其它语言的残留源码；有残留时连旧产物一起清空，避免运行上一个项目的 exe
    const cleaned = await api.prepareProjectSrc(root, skills.language);
    if (cleaned > 0) {
      log.push(
        "SYS",
        `已清理 ${cleaned} 个旧语言残留源码并清空旧产物，本项目只保留「${skills.currentTitle}」`,
        "warn",
      );
    }
    const r = await api.writeCode(root, code, skills.language);
    // 【硬性时序】写入成功是编译的前置条件：没有源码文件就立刻报错，绝不触发 build.start
    if (!r.entryPath || !r.files?.length) {
      lastSaveError.value = "写入失败：后端未返回任何源码文件，已取消编译";
      log.push("SYS", lastSaveError.value, "err");
      return;
    }
    preview.set(code, "手动编辑");
    log.push(
      "BUILD",
      `已保存 ${r.files.length} 个文件（${r.files.map((f) => f.path).join("、")}），开始本地编译…`,
      "ok",
    );
    await build.start(root);
    if (build.startError) {
      lastSaveError.value = build.startError;
      log.push("SYS", `构建受理失败：${build.startError}`, "err");
    }
  } catch (e) {
    lastSaveError.value = errMsg(e);
    // 命中 HTML 完整性体检 → 展示【强制忽略校验并编译】逃生口
    htmlValidationBlocked.value = /HTML 不完整|HTML_INCOMPLETE/.test(lastSaveError.value);
    log.push("SYS", `保存失败：${errMsg(e)}`, "err");
  } finally {
    savingCode.value = false;
  }
}

/**
 * 强制忽略 HTML 完整性校验并编译（用户点选的逃生口）：
 * 后端在 html_fatal_problem 命中时本会拒绝落盘，此按钮带 skip_html_validation=true 重试，
 * 直接落盘并编译（风险自负）。用于「肉眼确认代码完整、但体检误报未闭合」的场景。
 */
async function forceSaveIgnoringValidation() {
  if (!editor || savingCode.value || build.busy || !project.root) return;
  const code = editor.getValue();
  if (!code.trim()) {
    lastSaveError.value = "编辑器为空，没有可保存的代码";
    return;
  }
  savingCode.value = true;
  lastSaveError.value = "";
  htmlValidationBlocked.value = false;
  try {
    const r = await api.writeCode(project.root, code, skills.language, true);
    if (!r.entryPath || !r.files?.length) {
      lastSaveError.value = "写入失败：后端未返回任何源码文件，已取消编译";
      log.push("SYS", lastSaveError.value, "err");
      return;
    }
    preview.set(code, "强制忽略校验");
    log.push(
      "BUILD",
      "已【强制忽略完整性校验】并落盘，开始本地编译…（用户确认代码完整，风险自负）",
      "warn",
    );
    await build.start(project.root);
    if (build.startError) {
      lastSaveError.value = build.startError;
      log.push("SYS", `构建受理失败：${build.startError}`, "err");
    }
  } catch (e) {
    lastSaveError.value = errMsg(e);
    log.push("SYS", `保存失败：${errMsg(e)}`, "err");
  } finally {
    savingCode.value = false;
  }
}

/** 保存失败后的兜底：把当前报错原样反馈网页 AI 要求重写，并恢复自动循环 */
async function forceRewrite(): Promise<void> {
  if (!lastSaveError.value.trim()) return;
  const reason = lastSaveError.value;
  lastSaveError.value = "";
  await agent.forceRewrite(reason);
}

// ---------- 磁盘历史版本：一键回滚到写入前的自动备份 ----------
const historyOpen = ref(false);
const historyLoading = ref(false);
const historyList = ref<HistoryMeta[]>([]);
const restoringId = ref("");

function fmtTs(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function toggleHistory() {
  if (historyOpen.value) {
    historyOpen.value = false;
    return;
  }
  if (!project.root) {
    log.push("SYS", "请先选择项目目录，再查看历史版本", "warn");
    return;
  }
  historyOpen.value = true;
  historyLoading.value = true;
  try {
    historyList.value = await api.listCodeHistory(project.root);
  } catch (e) {
    historyList.value = [];
    log.push("SYS", `读取历史版本失败：${errMsg(e)}`, "err");
  } finally {
    historyLoading.value = false;
  }
}

/** 回滚：写回 src/（删除快照外文件）→ 编辑器同步 → 自动重新构建 */
async function restoreHistory(h: HistoryMeta) {
  if (!project.root || restoringId.value) return;
  restoringId.value = h.id;
  historyOpen.value = false;
  try {
    const r = await api.restoreCodeHistory(project.root, h.id);
    const bundle = await api.readProjectSources(project.root);
    const file =
      bundle.files.find((f) => f.path === r.entryPath) ??
      bundle.files.find((f) => /\.(cpp|py|html)$/i.test(f.path)) ??
      bundle.files[0];
    if (file) preview.set(file.code, `回滚 · ${h.label}`);
    log.push(
      "SYS",
      `已回滚到「${h.label}」（${fmtTs(h.ts)}），写回 ${r.files.length} 个文件，开始重新构建…`,
      "ok",
    );
    await build.start(project.root);
    if (build.startError) log.push("SYS", `构建受理失败：${build.startError}`, "err");
  } catch (e) {
    log.push("SYS", `回滚失败：${errMsg(e)}`, "err");
  } finally {
    restoringId.value = "";
  }
}

function onDocPointer(e: MouseEvent) {
  if (!historyOpen.value) return;
  const t = e.target as HTMLElement | null;
  if (!t?.closest(".hist-wrap")) historyOpen.value = false;
}

// 网页回传 / 历史版本切换 / 回滚 → 同步进编辑器（内容相同则不动，保留用户光标）
// 300ms 防抖：RPA 高频抓取/流式更新场景下避免每帧 setValue 触发 Monaco 全量重排版；
// 大文件时 setValue 走 resolveEditorValue() 截断，不全量传 Monaco。
let setValueTimer: ReturnType<typeof setTimeout> | null = null;
watch(() => preview.code, (code) => {
  if (setValueTimer !== null) clearTimeout(setValueTimer);
  setValueTimer = setTimeout(() => {
    setValueTimer = null;
    if (!editor || editor.getValue() === resolveEditorValue()) return;
    editor.setValue(resolveEditorValue());
    syncDecorations();
    // 新代码落盘后自动滚到末尾（API 生成/修复完成时，用户最关心的是最新代码）
    const model = editor.getModel();
    if (model) editor.revealLine(model.getLineCount(), monaco?.editor.ScrollType.Smooth ?? 0);
  }, 300);
});
// 技能切换 → 切换 C++/Python 语法高亮
watch(() => skills.language, () => {
  if (!monaco) return; // monaco 尚未懒加载完成时，语言会随 create 的初始值生效
  const model = editor?.getModel();
  if (model) monaco.editor.setModelLanguage(model, monacoLanguage());
});
// 深浅色切换 → 立刻换掉 Monaco 主题（不必重建编辑器，保留光标与滚动位置）
watch(() => theme.isDark, () => {
  monaco?.editor.setTheme(monacoTheme());
});

onMounted(() => {
  document.addEventListener("mousedown", onDocPointer);
  void (async () => {
    if (!editorEl.value) return;
    const m = await loadMonaco();
    // await 期间组件可能已被卸载（比如切到聊天模式）：此时放弃创建
    if (!editorEl.value) return;
    editor = m.editor.create(editorEl.value, {
      value: resolveEditorValue(),
      language: monacoLanguage(),
      theme: monacoTheme(),
      automaticLayout: true,
      fontSize: 12.5,
      fontFamily: "Consolas, monospace",
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      tabSize: 4,
      wordWrap: "on",
      padding: { top: 8 },
      // 大文件防卡顿：只读 + 强制大文件优化 + 超长行 tokenize 上限 + 关校验装饰
      readOnly: editorReadOnly.value,
      largeFileOptimizations: true,
      maxTokenizationLineLength: 20000,
      renderValidationDecorations: "off",
    });
    decorations = editor.createDecorationsCollection();
    syncDecorations();
    editorLoading.value = false;
  })();
});
onUnmounted(() => {
  document.removeEventListener("mousedown", onDocPointer);
  if (setValueTimer !== null) clearTimeout(setValueTimer);
  editor?.dispose();
  editor = null;
});
</script>

<template>
  <div class="panel">
    <!-- 顶部极简操作栏：历史版本下拉 + 保存并编译主按钮 -->
    <div class="code-bar">
      <span
        v-if="codeSourceLabel"
        class="code-badge"
        :class="{ manual: manualCopied }"
        :title="`当前代码来源：${codeSourceLabel}`"
      >
        {{ manualCopied ? "✋ " : "" }}{{ codeSourceLabel }}
      </span>
      <!-- 总控调度徽标：唯一入口的实时状态（需求分析 → 环境部署 → 代码生成 → 修复） -->
      <span
        class="orch-badge"
        :class="orchestrator.badge.level"
        :title="`总控调度 Agent · ${orchestrator.badge.text}${orchestrator.lastPrompt ? ' · ' + orchestrator.lastPrompt.slice(0, 60) : ''}`"
      >
        👑 {{ orchestrator.badge.text }}
      </span>
      <!-- 「文件已更新」绿点：主脑 write_file/apply_patch 落盘后实时提示 -->
      <span
        v-if="fileUpdatedVisible"
        class="file-updated-dot"
        :title="`主脑已更新：${preview.fileUpdatedPath || '代码文件'}`"
      >
        <i class="dot"></i>文件已更新
      </span>
      <!-- 右侧弹性占位：把图标按钮组推到行尾 -->
      <span class="bar-flex"></span>
      <!-- 图标按钮组：只显示图标不显示文字，鼠标悬停经 title 浮出说明 -->
      <button
        class="tool icon-only"
        :class="{ busy: captureConfirming }"
        :disabled="captureConfirming || !webchat.mounted"
        :title="webchat.mounted
          ? '手动确认抓取完毕：网页 AI 已输出完毕但平台卡在静默/完整性校验时，点击强制抓取当前代码并回传编译（跳过校验，绝不再死等）'
          : '中间网页未挂载'"
        @click="confirmCaptureDone"
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M8.5 12.5l2.5 2.5 5-5" />
        </svg>
      </button>
      <div class="hist-wrap">
        <button
          class="tool icon-only"
          :class="{ busy: !!restoringId }"
          :disabled="!project.root || !!restoringId"
          :title="project.root
            ? '历史版本：每次写入代码前自动备份，可一键回滚'
            : '请先选择项目目录'"
          @click="toggleHistory"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3.5 2" />
          </svg>
        </button>
        <div v-if="historyOpen" class="hist-menu">
          <div class="hist-head">历史版本（新 → 旧）</div>
          <div v-if="historyLoading" class="hist-empty">读取中…</div>
          <div v-else-if="!historyList.length" class="hist-empty">
            还没有快照：每次写入代码前会自动备份
          </div>
          <button
            v-for="h in historyList.slice(0, 20)"
            :key="h.id"
            class="hist-item"
            :disabled="!!restoringId"
            :title="`回滚到「${h.label}」：覆盖当前 src/ 并重新构建`"
            @click="restoreHistory(h)"
          >
            <span class="hist-label">{{ h.label }}</span>
            <span class="hist-meta">
              {{ fmtTs(h.ts) }} · {{ h.fileCount }} 个文件 · {{ (h.totalBytes / 1024).toFixed(1) }} KB
            </span>
          </button>
        </div>
      </div>
      <button
        class="tool icon-only"
        :class="{ busy: pickingIcon }"
        :disabled="!project.root || pickingIcon"
        :title="project.root
          ? '设置图标：选择一张 PNG 作为应用图标，转成多尺寸 ICO，下次编译自动注入 exe 的窗口/任务栏图标'
          : '请先选择项目目录'"
        @click="pickIcon"
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <path d="M21 15l-5-5L5 21" />
        </svg>
      </button>
      <button
        class="tool primary icon-only"
        :class="{ busy: savingCode || build.busy }"
        :disabled="savingCode || build.busy || (isLargeFile && !showFull)"
        :title="project.root
          ? (isLargeFile && !showFull
            ? `文件过大（${lineCountOf(preview.code)} 行），已折叠显示前 ${LARGE_FILE_LINES} 行（只读），请先「加载全文」再保存`
            : '保存并编译：把编辑器中的最新代码覆盖写入本地文件，并立即触发一次本地编译（不走 AI）')
          : '请先选择项目目录'"
        @click="saveAndBuild"
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z" />
          <path d="M17 21v-8H7v8" />
          <path d="M7 3v5h8" />
        </svg>
      </button>
      <!-- 更多操作（竖三点）：从顶栏迁入工具栏行尾，与图标按钮同排 -->
      <KebabMenu />
    </div>

    <!-- 大文件防卡顿提示条：>2000 行时不全量渲染，只读 + 截断显示，可手动加载全文（终态可见：已加载后禁用+文案切换） -->
    <div v-if="isLargeFile" class="large-file-bar">
      <span>
        <template v-if="!showFull">
          ⚠️ 大文件：共 {{ lineCountOf(preview.code).toLocaleString() }} 行，仅显示前
          {{ LARGE_FILE_LINES.toLocaleString() }} 行（只读，防卡顿）。保存前请先加载全文，避免代码被截断。
        </template>
        <template v-else>
          ✅ 已加载全文（{{ lineCountOf(preview.code).toLocaleString() }} 行，只读模式）。可正常保存。
        </template>
      </span>
      <button
        class="tool"
        :disabled="savingCode || build.busy || showFull"
        :title="showFull ? '已加载全文（只读）' : `加载全部 ${lineCountOf(preview.code).toLocaleString()} 行（仍只读，防卡顿）`"
        @click="loadFull"
      >
        {{ showFull ? "✓ 已加载全文" : "📄 加载全文" }}
      </button>
    </div>

    <!-- 需求理解卡：发送前展示平台对需求的结构化理解与能力三态（非阻塞） -->
    <RequirementCard />

    <!-- 超纲依赖熔断：黄色提示条（不阻断查看/编辑，仅告知平台能力边界） -->
    <div v-if="agent.depLimitTip" class="dep-limit">
      <span class="dep-limit-text">⚠️ {{ agent.depLimitTip }}</span>
      <button class="dep-limit-close" title="关闭提示" @click="agent.depLimitTip = ''">×</button>
    </div>

    <!-- 保存/编译失败：展示后端原始报错，并提供一键打回网页 AI 重写；HTML 体检拦截时额外给强制忽略逃生口 -->
    <div v-if="lastSaveError" class="save-error">
      <span class="save-error-text" :title="lastSaveError">❌ {{ lastSaveError }}</span>
      <button
        v-if="htmlValidationBlocked"
        class="tool force"
        :disabled="savingCode || build.busy"
        title="肉眼确认编辑器代码完整但体检误报未闭合时使用：跳过 HTML 完整性体检直接落盘并编译（风险自负）"
        @click="forceSaveIgnoringValidation"
      >
        {{ savingCode ? "保存中…" : "🧨 强制忽略校验并编译" }}
      </button>
      <button
        class="tool rewrite"
        :disabled="savingCode || agent.envRejectBusy"
        title="把这条报错原样发给网页 AI，要求它重写代码并恢复自动循环"
        @click="forceRewrite"
      >
        {{ agent.envRejectBusy ? "发送中…" : "🔄 强制请求 AI 重写" }}
      </button>
    </div>

    <div v-if="agent.reviewing" class="review-toast">
      ⚔️ 审查员正在阅读代码…
    </div>

    <div class="editor-wrap">
      <div ref="editorEl" class="editor"></div>
      <div v-if="editorLoading && preview.code" class="empty editor-empty">
        编辑器加载中…
      </div>
      <div v-if="!preview.code" class="editor-empty empty-state">
        <div class="empty-art" aria-hidden="true">
          <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
            <rect x="7" y="12" width="50" height="40" rx="9" />
            <path d="M24 27l-7 5 7 5M40 27l7 5-7 5M34 24l-4 16" />
          </svg>
        </div>
        <div class="empty-title">{{ emptyTitle }}</div>
        <p class="empty-desc">{{ emptyDesc }}</p>
      </div>
    </div>

  </div>
</template>

<style scoped>
.panel { display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; position: relative; }
/* 「审查员阅读中」小窗（辩论模式的唯一残留提示） */
.review-toast {
  position: absolute; top: 10px; left: 50%; transform: translateX(-50%); z-index: 25;
  padding: 8px 16px; border-radius: 8px; font-size: 12.5px; font-weight: 600;
  color: #e9d5ff; background: rgba(46, 26, 71, 0.95);
  border: 1px solid rgba(199, 146, 234, 0.55);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.5);
  animation: reviewPulse 1.2s ease-in-out infinite;
  pointer-events: none; white-space: nowrap;
}
@keyframes reviewPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.6; } }
/* 顶部极简操作栏：左历史下拉，右保存并编译主按钮 */
.code-bar {
  flex-shrink: 0; display: flex; align-items: center; gap: 8px;
  padding: 6px 10px; border-bottom: 1px solid var(--border-color);
  background: var(--bg-base); position: relative; z-index: 20;
}
/* 右侧弹性占位：把主按钮与三点气泡推到行尾 */
.bar-flex { flex: 1; min-width: 0; }
/* 图标按钮：只显示 SVG 不显示文字，悬停 title 浮出说明 */
.tool.icon-only {
  width: 30px; height: 26px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0;
}
.tool.icon-only svg { display: block; }
/* 忙碌反馈：图标旋转 */
.tool.icon-only.busy svg { animation: iconSpin 0.9s linear infinite; }
@keyframes iconSpin { to { transform: rotate(360deg); } }
/* 历史版本下拉靠行尾：菜单改为向左对齐，避免溢出右边界 */
.code-bar .hist-menu { left: auto; right: 0; }
/* 代码来源徽标：手动复制通道用橙色高亮，提醒此时代码不会自动编译 */
.code-badge {
  flex-shrink: 1; min-width: 0; max-width: 42%;
  font-size: 11px; line-height: 1; padding: 4px 8px;
  border: 1px solid var(--border-color); border-radius: 999px;
  color: var(--text-muted); background: var(--bg-elevated);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.code-badge.manual {
  color: #ffb86b; border-color: rgba(255, 184, 107, 0.5);
  background: rgba(255, 184, 107, 0.12);
}
/* 总控徽标：金色胶囊，busy 时呼吸脉冲；idle 时低调 */
.orch-badge {
  flex-shrink: 0; font-size: 11px; line-height: 1; padding: 4px 9px;
  border: 1px solid rgba(214, 178, 86, 0.45); border-radius: 999px;
  color: #e8c979; background: rgba(214, 178, 86, 0.1);
  white-space: nowrap; user-select: none;
}
.orch-badge.busy { animation: orch-pulse 1.8s ease-in-out infinite; }
.orch-badge.ok {
  color: #7bdcb5; border-color: rgba(123, 220, 181, 0.5); background: rgba(123, 220, 181, 0.12);
}
.orch-badge.err {
  color: #ff8f8f; border-color: rgba(255, 143, 143, 0.5); background: rgba(255, 143, 143, 0.12);
}
.orch-badge.idle { opacity: 0.55; }
@keyframes orch-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(214, 178, 86, 0); }
  50% { box-shadow: 0 0 0 3px rgba(214, 178, 86, 0.16); }
}
/* 「文件已更新」绿点徽章：主脑落盘后 3 秒提示 */
.file-updated-dot {
  flex-shrink: 0; display: inline-flex; align-items: center; gap: 5px;
  font-size: 11px; line-height: 1; padding: 4px 9px;
  border: 1px solid rgba(34, 197, 94, 0.5); border-radius: 999px;
  color: #7bdcb5; background: rgba(34, 197, 94, 0.12);
  white-space: nowrap; user-select: none;
  animation: fileUpdatedIn 0.2s ease;
}
.file-updated-dot .dot {
  width: 7px; height: 7px; border-radius: 50%;
  background: #2ecc71; box-shadow: 0 0 6px rgba(46, 204, 113, 0.8);
  animation: dotPulse 1.2s ease-in-out infinite;
}
@keyframes dotPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
@keyframes fileUpdatedIn { from { opacity: 0; transform: translateY(-3px); } to { opacity: 1; transform: none; } }
.tool {
  font-size: 11px; padding: 3px 8px; border-radius: 4px; cursor: pointer;
  white-space: nowrap; flex-shrink: 0;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
}
.tool.primary {
  border: 1px solid rgba(110, 152, 255, 0.65);
  background: rgba(77, 107, 254, 0.14);
  color: #9db8ff; font-weight: 600;
  border-radius: 999px; padding: 3px 11px;
}
.tool:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.tool.primary:hover:not(:disabled) {
  border-color: #7aa2ff; background: rgba(77, 107, 254, 0.26); color: #c7d7ff;
}
/* 浅色主题：同样的蓝描边胶囊，字色压深保证可读 */
:global(:root[data-theme="light"]) .tool.primary {
  border-color: rgba(77, 107, 254, 0.5);
  background: rgba(77, 107, 254, 0.09);
  color: #3f5fd0;
}
:global(:root[data-theme="light"]) .tool.primary:hover:not(:disabled) {
  border-color: #4d6bfe; background: rgba(77, 107, 254, 0.16); color: #2b46b8;
}
.tool:disabled { opacity: 0.5; cursor: not-allowed; }
/* 大文件防卡顿提示条：琥珀色，与超纲依赖提示同风格 */
.large-file-bar {
  flex-shrink: 0; display: flex; align-items: center; gap: 10px;
  padding: 7px 12px; border-bottom: 1px solid rgba(250, 204, 21, 0.5);
  background: rgba(250, 204, 21, 0.13);
}
.large-file-bar span {
  flex: 1; min-width: 0; font-size: 12px; line-height: 1.5; color: #ffd166;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
:global(:root[data-theme="light"]) .large-file-bar {
  background: #fff8e1; border-bottom-color: #e6c35c;
}
:global(:root[data-theme="light"]) .large-file-bar span { color: #8a6100; }
/* 超纲依赖软熔断提示：琥珀色提示条，明确平台能力边界 */
.dep-limit {
  flex-shrink: 0; display: flex; align-items: center; gap: 8px;
  padding: 8px 12px; border-bottom: 1px solid rgba(250, 204, 21, 0.5);
  background: rgba(250, 204, 21, 0.13);
}
.dep-limit-text { flex: 1; min-width: 0; font-size: 12px; line-height: 1.5; color: #ffd166; }
.dep-limit-close {
  flex-shrink: 0; width: 20px; height: 20px; padding: 0; line-height: 1;
  border: none; border-radius: 4px; background: transparent;
  color: #ffd166; font-size: 16px; cursor: pointer;
}
.dep-limit-close:hover { background: rgba(250, 204, 21, 0.2); }
:global(:root[data-theme="light"]) .dep-limit {
  background: #fff8e1; border-bottom-color: #e6c35c;
}
:global(:root[data-theme="light"]) .dep-limit-text,
:global(:root[data-theme="light"]) .dep-limit-close { color: #8a6100; }
/* 保存/编译失败错误条：一行原始报错 + 强制请求 AI 重写 */
.save-error {
  flex-shrink: 0; display: flex; align-items: center; gap: 8px;
  padding: 5px 10px; border-bottom: 1px solid rgba(239, 68, 68, 0.42);
  background: rgba(239, 68, 68, 0.1);
}
.save-error-text {
  flex: 1; min-width: 0; font-size: 11.5px; line-height: 1.4; color: #ff9b9b;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.tool.rewrite {
  border-color: rgba(255, 184, 107, 0.65);
  background: rgba(255, 184, 107, 0.14);
  color: #ffb86b; font-weight: 600;
}
.tool.rewrite:hover:not(:disabled) {
  border-color: #ffc98a; background: rgba(255, 184, 107, 0.26); color: #ffd7a6;
}
/* 强制忽略校验并编译：HTML 体检拦截时的逃生口（醒目的琥珀色，区别于 AI 重写的橙色） */
.tool.force {
  border-color: rgba(120, 144, 255, 0.65);
  background: rgba(120, 144, 255, 0.14);
  color: #9fb0ff; font-weight: 600;
}
.tool.force:hover:not(:disabled) {
  border-color: #b9c4ff; background: rgba(120, 144, 255, 0.26); color: #cdd6ff;
}
/* 历史版本下拉：与发送节奏菜单同款浮层 */
.hist-wrap { position: relative; flex-shrink: 0; }
.hist-menu {
  position: absolute; top: calc(100% + 6px); left: 0; z-index: 40;
  width: 268px; max-height: 320px; overflow-y: auto;
  display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  border-radius: 6px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.hist-head { padding: 5px 9px 7px; font-size: 11px; color: var(--text-muted); }
.hist-empty { padding: 10px 9px; font-size: 12px; color: var(--text-muted); line-height: 1.6; }
.hist-item {
  display: flex; flex-direction: column; gap: 2px; text-align: left;
  padding: 7px 9px; border: none; border-radius: 4px; cursor: pointer;
  background: transparent; color: var(--text-main);
}
.hist-item:hover:not(:disabled) { background: var(--bg-panel); }
.hist-item:disabled { opacity: 0.5; cursor: not-allowed; }
.hist-label { font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hist-meta { font-size: 10.5px; color: var(--text-muted); white-space: nowrap; }
.ver {
  font-size: 11px; color: var(--text-main); background: var(--bg-elevated);
  border: 1px solid var(--border-color); border-radius: 4px; padding: 1px 6px;
  max-width: 140px; white-space: nowrap; flex-shrink: 0;
}
.empty {
  flex: 1; display: flex; align-items: center; justify-content: center;
  color: var(--text-muted); font-size: 13px; padding: 20px;
}
/* Monaco 编辑器容器：v-show 常驻 DOM，切 tab 不销毁实例；底色跟随主题，避免浅色模式下露出一块黑边 */
.editor-wrap { position: relative; flex: 1; min-height: 0; background: var(--editor-bg); }
.editor { position: absolute; inset: 0; }
.editor-empty {
  position: absolute; inset: 0; z-index: 5; background: var(--editor-bg);
  text-align: center; line-height: 1.8;
}
/* 空状态：插画 + 标题 + 引导文案，区分「未选目录」和「等待生成」 */
.empty-state {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 10px; padding: 24px 28px; line-height: 1.5;
}
.empty-art {
  width: 64px; height: 64px; border-radius: 18px;
  display: flex; align-items: center; justify-content: center;
  color: var(--accent);
  background: linear-gradient(135deg, rgba(110, 168, 254, 0.16), rgba(167, 139, 250, 0.12));
  border: 1px solid var(--border-color);
}
.empty-art svg { width: 34px; height: 34px; }
.empty-title { font-size: 14px; font-weight: 700; color: var(--text-main); }
.empty-desc { margin: 0; max-width: 330px; font-size: 12px; line-height: 1.7; color: var(--text-muted); }
/* Diff 补丁新增行：绿色高亮（Monaco 装饰，命中 patch.addedLines 的行） */
:deep(.monaco-patched-line) {
  background: rgba(34, 197, 94, 0.14);
  box-shadow: inset 2px 0 0 rgba(34, 197, 94, 0.85);
}
</style>
